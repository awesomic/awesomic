/**
 * An Agent Fusion panel whose proposals settled but never reached the parent (#2181).
 *
 * The children run before the parent provider launches, and they are paid by
 * then. A budget pause (the children's own spend is what trips it), a Stop, or
 * a failure can still end the turn in that window. The settled proposals used
 * to live only in the parent's prompt, so the turn ended and they were gone.
 *
 * A turn in that state posts one chat reply that says so and carries the exact
 * synthesis prompt the parent never received (`fusionSynthesisPending`, masked
 * like every envelope, stripped from the public wire). The chat's next parent
 * run — Continue on the budget check-in card, or the next message — reads it
 * and combines the proposals; the children never run again. A saved panel
 * stays until a parent launch receives it, which clears it (`clearSavedFusionPanels`),
 * so a Studio note, a wrap-up, a post from another chat, or another stopped turn
 * in between cannot drop it.
 */

import type { PgPool } from "@/db/pool.ts";
import { DatabaseError, isValidUUID, ValidationError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import { AGENT_MESSAGE_DELTA_EVENT } from "@/shared/types/events.ts";
import {
  readTeamModelAllowlist,
  readTeamModelAllowlistForTeam,
  type TeamModelAllowlist,
} from "../model-capabilities/team-model-allowlist.ts";
import type { NormalizedEvent } from "../providers/normalized-event.ts";
import { type AgentTag, isAgentTag } from "./contract.ts";

const log = createLogger("fusion-pending-synthesis");

/** Separates saved panels when more than one waits (a saved panel stopped again with a new one). */
const PENDING_PANEL_DIVIDER = "\n\n---\n\n";
const PENDING_START = "<saved_agent_fusion_proposals>";
const PENDING_END = "</saved_agent_fusion_proposals>";

/** One proposer of a panel: what the synthesizer upgrade and its admission judge. */
export interface FusionPanelMember {
  tag: AgentTag;
  model?: string;
}

/** What the turn's Fusion fan-out settled: the parent's synthesis prompt, its proposers, and how many finished. */
export interface SettledFusionPanel {
  synthesisPrompt: string;
  panel: FusionPanelMember[];
  finishedProposals: number;
  totalProposals: number;
}

/** What a saved reply carries: the anonymized synthesis prompt and the panel it came from. */
export interface SavedFusionPanel {
  prompt: string;
  panel: FusionPanelMember[];
}

/**
 * Saved panels as one parent run receives them, with the team allowlist the
 * synthesizer upgrade they ask for is judged against (the door judged the
 * original turn's; a later parent run may differ in root or allowlist).
 */
export interface PendingFusionSynthesis extends SavedFusionPanel {
  teamModelAllowlist: TeamModelAllowlist;
}

/**
 * The reply a turn posts when its settled panel never reached the parent, or
 * `null` when nothing is worth keeping: no panel, or no proposal finished.
 */
export function pendingFusionSynthesisReply(
  panel: SettledFusionPanel | null,
): { text: string; fusionSynthesisPending: SavedFusionPanel } | null {
  if (!panel || panel.finishedProposals === 0) return null;
  const finished = `${panel.finishedProposals} of ${panel.totalProposals} ${panel.totalProposals === 1 ? "agent" : "agents"} finished`;
  return {
    text: `Agent Fusion stopped before combining: ${finished}. Their proposals are saved, and your next message (or Continue) combines them.`,
    fusionSynthesisPending: { prompt: panel.synthesisPrompt, panel: panel.panel },
  };
}

/**
 * Evidence the parent model read its prompt: its own output or an inference
 * that used tokens. A launch, a lifecycle or an error is not — those can come from a
 * run that failed before the model saw anything.
 */
export function isParentModelOutput(event: NormalizedEvent): boolean {
  switch (event.type) {
    case "message":
      return event.role === "assistant" && !event.subagentId;
    case AGENT_MESSAGE_DELTA_EVENT:
    case "thinking":
    case "tool_use":
      return !event.subagentId;
    case "usage.delta":
      // Claude Code reports a zero-token usage for the notice it fabricates when
      // a call fails before any inference (a limit, an auth refusal): not a read.
      return (event.usage.inputTokens ?? 0) + (event.usage.outputTokens ?? 0) > 0;
    default:
      return false;
  }
}

/**
 * The saved panel a reply carries, or `null` for any other message. Every
 * field is checked; a malformed record is refused whole rather than combined
 * with a panel the upgrade would misjudge.
 */
export function readPendingFusionSynthesis(content: unknown): SavedFusionPanel | null {
  if (!isRecord(content) || content.type !== "message" || content.role !== "assistant") return null;
  const pending = content.fusionSynthesisPending;
  if (!isRecord(pending) || typeof pending.prompt !== "string" || !pending.prompt.trim()) return null;
  if (!Array.isArray(pending.panel) || pending.panel.length === 0) return null;
  const panel: FusionPanelMember[] = [];
  for (const member of pending.panel) {
    if (!isRecord(member) || typeof member.tag !== "string" || !isAgentTag(member.tag)) return null;
    if (member.model !== undefined && (typeof member.model !== "string" || !member.model.trim())) return null;
    panel.push({ tag: member.tag, ...(member.model !== undefined ? { model: member.model } : {}) });
  }
  return { prompt: pending.prompt, panel };
}

/**
 * The parent's prompt followed by a saved panel. It follows the prompt, so a
 * fresh session's Studio preamble and history keep leading
 * (`splitTurnContextPreamble`) and a Fusion request keeps its leading tags.
 */
export function withPendingFusionSynthesis(pending: string | null | undefined, rootPrompt: string): string {
  if (!pending) return rootPrompt;
  return [
    rootPrompt,
    "",
    "Saved Agent Fusion proposals: an earlier turn in this chat ran Agent Fusion proposers, but it stopped before you",
    "combined their proposals (a budget pause, a Stop, or a failure). They are below exactly as they finished. Do not run",
    "those agents again. If the request above continues that request — for example, the user chose Continue after a",
    "pause — act as the synthesizer for them now, following the instructions inside. Otherwise use them only as context.",
    PENDING_START,
    pending,
    PENDING_END,
  ].join("\n");
}

/** Every panel the chat saved and no parent launch has received yet, oldest first, or `null`. */
export async function loadPendingFusionSynthesis(
  pool: Pick<PgPool, "query">,
  taskId: string,
): Promise<SavedFusionPanel | null> {
  assertTaskId(taskId);
  try {
    const result = await pool.query<{ content: unknown }>(
      `SELECT am.content
         FROM agent_sessions s
         JOIN agent_messages am ON am.session_id = s.id
        WHERE s.task_id = $1
          AND am.role = 'assistant'
          AND am.message_type = 'message'
          AND am.parent_id IS NULL
          AND am.subagent_id IS NULL
          AND jsonb_typeof(am.content->'fusionSynthesisPending') = 'object'
        ORDER BY s.created_at ASC, s.id ASC, am.seq ASC, am.id ASC`,
      [taskId],
    );
    const saved = result.rows.flatMap((row) => readPendingFusionSynthesis(row.content) ?? []);
    return saved.length > 0
      ? {
          prompt: saved.map((entry) => entry.prompt).join(PENDING_PANEL_DIVIDER),
          panel: saved.flatMap((entry) => entry.panel),
        }
      : null;
  } catch (error) {
    throw new DatabaseError(
      `Failed to load the saved Agent Fusion panel for task ${taskId}`,
      error instanceof Error ? error : undefined,
    );
  }
}

/** A parent launch received the chat's saved panels: none is pending any more. */
export async function clearSavedFusionPanels(pool: Pick<PgPool, "query">, taskId: string): Promise<void> {
  assertTaskId(taskId);
  try {
    await pool.query(
      `UPDATE agent_messages AS am
          SET content = am.content - 'fusionSynthesisPending'
         FROM agent_sessions s
        WHERE am.session_id = s.id
          AND s.task_id = $1
          AND am.role = 'assistant'
          AND am.message_type = 'message'
          AND am.parent_id IS NULL
          AND am.subagent_id IS NULL
          AND am.content ? 'fusionSynthesisPending'`,
      [taskId],
    );
  } catch (error) {
    throw new DatabaseError(
      `Failed to clear the saved Agent Fusion panels for task ${taskId}`,
      error instanceof Error ? error : undefined,
    );
  }
}

/**
 * What one turn hands its loop: the chat's saved panels with the team
 * allowlist their synthesizer upgrade is judged against, and how to clear them
 * once its parent model has them. A failed read fails open — the panels stay
 * saved for a later turn, so the worst case is a later combine, never a loss.
 */
export async function savedFusionPanelsForTurn(
  pool: Pick<PgPool, "query">,
  turn: { taskId: string; teamId: string | null; actorUserId: string | null },
): Promise<{
  pendingFusionSynthesis: PendingFusionSynthesis | null;
  onSavedFusionPanelDelivered?: () => Promise<void>;
}> {
  const pendingFusionSynthesis = await readPendingForTurn(pool, turn).catch((error: unknown) => {
    log.warn("saved Agent Fusion panel read failed", { task_id: turn.taskId, error: String(error) });
    return null;
  });
  return pendingFusionSynthesis
    ? { pendingFusionSynthesis, onSavedFusionPanelDelivered: () => clearSavedFusionPanels(pool, turn.taskId) }
    : { pendingFusionSynthesis };
}

async function readPendingForTurn(
  pool: Pick<PgPool, "query">,
  turn: { taskId: string; teamId: string | null; actorUserId: string | null },
): Promise<PendingFusionSynthesis | null> {
  const saved = await loadPendingFusionSynthesis(pool, turn.taskId);
  if (!saved) return null;
  // The same allowlist the chat door reads for this sender and team (`agent-turn-admission.ts`).
  // A turn with neither (a server-written turn with no team) has no allowlist to apply, as at its door.
  const teamModelAllowlist = turn.teamId
    ? await readTeamModelAllowlistForTeam(pool, turn.teamId, turn.actorUserId)
    : turn.actorUserId
      ? await readTeamModelAllowlist(pool, turn.actorUserId)
      : null;
  return { ...saved, teamModelAllowlist };
}

function assertTaskId(taskId: string): void {
  if (!isValidUUID(taskId)) {
    throw new ValidationError("task_id must be a valid UUID", { task_id: "must be a valid UUID" });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
