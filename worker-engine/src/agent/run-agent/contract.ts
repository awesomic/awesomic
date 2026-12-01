/**
 * The agent-facing `run_agent` contract: one tool, on the `agents` MCP server,
 * that lets the running agent start another agent (any provider and model its
 * author may run) as a sub-agent and get its answer back in the same turn.
 *
 * Import-light on purpose: the inline server, the studio-tools broker, the
 * stdio server, and the cross-worker bridge all parse through this one module.
 */

import { STUDIO_EFFORTS, type StudioEffort } from "@/agent/model-capabilities/types.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";

export const RUN_AGENT_MCP_SERVER = "agents";
export const RUN_AGENT_TOOL_NAME = "run_agent";
export const RUN_AGENT_TOOL = `mcp__${RUN_AGENT_MCP_SERVER}__${RUN_AGENT_TOOL_NAME}`;

/** Closed set the tool accepts for `agent`. */
export const RUN_AGENT_AGENTS = ["claude", "codex", "cursor", "opencode"] as const satisfies readonly AgentProviderId[];

/** Sub-agents one turn may start in total. A turn that needs more should do the work itself. */
export const MAX_RUN_AGENT_CALLS_PER_TURN = 8;
/** Sub-agents one turn may have running at once. Writers in the shared folder also run one at a time. */
export const MAX_CONCURRENT_RUN_AGENT_CALLS = 3;
/** `run_agent` calls one turn may make at all, refused ones included, so a looping agent cannot hammer route checks. */
export const MAX_RUN_AGENT_ATTEMPTS_PER_TURN = 20;
/** Hard wall-clock limit of one sub-agent run; it is stopped (and reads `timed_out`) after this. */
export const RUN_AGENT_CHILD_TIMEOUT_MS = 20 * 60_000;
/**
 * The longest one wait holds its call open. The answer is kept by the turn, so a
 * wait whose connection is lost costs only that wait, never the sub-agent's work.
 */
export const RUN_AGENT_WAIT_MS = 5 * 60_000;

export const RUN_AGENT_PROMPT_MAX = 50_000;
const RUN_AGENT_MODEL_MAX = 120;

/**
 * Leads with the per-turn limits, so the agent plans its fan-out inside them.
 * Claude Code shows an agent only the first 2048 characters of an MCP tool's
 * description, so the whole text stays under that (`contract.test.ts`).
 */
export const RUN_AGENT_TOOL_DESCRIPTION = [
  "Start another agent (Claude, Codex, Cursor, OpenCode; any model) as a sub-agent to delegate, review, or work in parallel, and collect its answer in this turn.",
  `Limit: one turn may start at most ${MAX_RUN_AGENT_CALLS_PER_TURN} sub-agents in total and run ${MAX_CONCURRENT_RUN_AGENT_CALLS} at once. Every start that launches one counts; waits, a repeat of a start you have not waited on yet, and refused starts do not (but at most ${MAX_RUN_AGENT_ATTEMPTS_PER_TURN} start calls in all). Plan to fit them (\`starts_left\` says how many remain).`,
  "Pick it by `model` (one the turn's context lists, if any; others are refused) or `agent` (its default model); default: your own agent.",
  "By default it works in this project folder and can change its files, but cannot read your `$TMPDIR` or chat context folder: put what it needs in `prompt` (or a project file you remove later). `isolated: true` gives it a read-only throwaway copy at another path (changes discarded; folders the project's `ignore` hides may be missing), so name files relative to the project folder.",
  "It starts fresh, without this conversation, and cannot start agents of its own.",
  `A start returns status \`running\` and an \`agent_id\` at once; call run_agent with only that \`agent_id\` to wait, which returns the result or, after ${RUN_AGENT_WAIT_MS / 60_000} minutes, \`running\` again. Start several, then wait on each, in parallel.`,
  "The answer is kept for this turn: if a wait fails or drops (e.g. `Transport closed`), wait again with the same `agent_id` instead of starting the work twice, unless the error says it stopped. Ending your turn stops any still running.",
  "If a start's answer is lost (no `agent_id`), repeat the exact same call: until you wait on it, it returns the same sub-agent. Word independent copies' prompts differently.",
  "Leave the files you gave a writing sub-agent alone until it answers.",
  "Its answer also shows in the chat: build on it, do not repeat it.",
  "The result is JSON: status, agent_id, text (its final answer), provider, model, starts_left, files_changed (files it wrote; one edited in place may be missing but is saved), and other_sub_agents (wait for any listed one whose answer you lack).",
].join(" ");

export const RUN_AGENT_ARGUMENT_DESCRIPTIONS = {
  agent_id: "The `agent_id` a start returned. Pass it alone to wait for that sub-agent's answer.",
  model:
    "Model id; when the turn's context lists the models `run_agent` can start, one of those. It names its agent. Omit to use the agent's default.",
  agent: "claude, codex, cursor, or opencode. Runs that agent; with `model`, it must be the model's own agent.",
  prompt: `The complete task for the sub-agent, to start one, at most ${RUN_AGENT_PROMPT_MAX} characters. It has no other context from this conversation.`,
  effort: "Reasoning effort: low, medium, high, or xhigh, when the model offers a choice.",
  isolated:
    "true runs it read-only in a throwaway copy of the project; default false runs it in this project folder with write access.",
} as const;

/**
 * The turn's note naming every model `run_agent` can start, so the agent picks
 * one on its first call instead of learning the list from a refusal. `models`
 * is what the turn's host admits (`RunAgentWorkerHost.modelsNote`);
 * `isolatedOnly` when a sub-agent cannot work in this chat's folder.
 *
 * The ids are scoped to `run_agent` by name: Claude read an unscoped "pass one
 * of them as `model`" as applying to its built-in Agent tool too, whose `model`
 * takes only its own short names, so the CLI refused each such call.
 */
export function runAgentPermittedModelsNote(models: readonly string[], options: { isolatedOnly: boolean }): string {
  if (models.length === 0) {
    return "Sub-agents: `run_agent` cannot start any model in this turn, so do the work yourself.";
  }
  const isolated = options.isolatedOnly
    ? " A sub-agent cannot work in this chat's folder, so also pass `isolated: true`."
    : "";
  return `Sub-agents: \`run_agent\` can start only these models in this turn: ${models.join(", ")}. Pass one of them as \`run_agent\`'s \`model\` (an agent's default may not be one of them); any other is refused.${isolated} These ids are for \`run_agent\` only: a built-in sub-agent tool (such as Claude's Agent tool) takes only the model names its own schema lists.`;
}

export interface RunAgentRequest {
  prompt: string;
  agent?: AgentProviderId;
  model?: string;
  effort?: StudioEffort;
  isolated: boolean;
}

/** Waiting for the answer of a sub-agent this turn started. Snake_case: it crosses the tool wire. */
export interface RunAgentWaitRequest {
  agent_id: string;
}

/** One `run_agent` call: start a sub-agent, or wait for one this turn started. */
export type RunAgentCall = RunAgentRequest | RunAgentWaitRequest;

export function isRunAgentWait(call: RunAgentCall): call is RunAgentWaitRequest {
  return "agent_id" in call;
}

const RUN_AGENT_STATUSES = ["completed", "failed", "interrupted", "timed_out", "running"] as const;
export type RunAgentStatus = (typeof RUN_AGENT_STATUSES)[number];

/** What the calling agent gets back, as JSON text. Snake_case: it crosses the tool wire. */
export interface RunAgentResult {
  status: RunAgentStatus;
  /**
   * Names the sub-agent for a later wait. Absent only from a worker that predates
   * waiting. During a release overlap the skew runs both ways: an old owner answers
   * a new caller's start with its final result (no wait needed), while an old
   * caller cannot read a new owner's `running` and reports the owner lost.
   */
  agent_id?: string;
  text: string;
  provider: AgentProviderId;
  model: string | null;
  files_changed?: string[];
  /**
   * How many more sub-agents this turn may start, so the caller plans within
   * the cap instead of meeting it on a refusal. Absent only from a worker that
   * predates it.
   */
  starts_left?: number;
  /**
   * The turn's other sub-agents and where each stands, so a caller whose wait
   * dropped learns at its next call that an answer is waiting for it. Absent
   * when there are none, or from a worker that predates it.
   */
  other_sub_agents?: RunAgentSubAgentStatus[];
}

/** One sub-agent of the turn, as another result names it. Snake_case: it crosses the tool wire. */
export interface RunAgentSubAgentStatus {
  agent_id: string;
  status: RunAgentStatus;
  /**
   * Set while it has not started: it is queued behind another sub-agent writing
   * in the shared folder, for this many whole seconds. Only with `status`
   * `running`, which every worker in a release overlap still parses.
   */
  queued_for_seconds?: number;
}

function parseSubAgentStatuses(raw: unknown): RunAgentSubAgentStatus[] | null {
  if (!Array.isArray(raw)) return null;
  const statuses: RunAgentSubAgentStatus[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || !isNonEmptyString(entry.agent_id) || !isOneOf(RUN_AGENT_STATUSES, entry.status)) {
      return null;
    }
    const queued = entry.queued_for_seconds;
    // Only a sub-agent that has not started yet queues: a settled one never carries it.
    if (
      queued !== undefined &&
      !(entry.status === "running" && Number.isSafeInteger(queued) && (queued as number) >= 0)
    ) {
      return null;
    }
    statuses.push({
      agent_id: entry.agent_id,
      status: entry.status,
      ...(queued !== undefined ? { queued_for_seconds: queued as number } : {}),
    });
  }
  return statuses;
}

/** A run's result, or why no sub-agent ran. The refusal text is addressed to the calling agent. */
export type RunAgentOutcome = { ok: true; result: RunAgentResult } | { ok: false; error: string };

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

/**
 * The one parse of a `run_agent` request, at every boundary it crosses (tool
 * input, the cross-worker bridge). Unknown fields are ignored; known fields
 * must have their exact shape.
 */
export function parseRunAgentRequest(raw: unknown): Parsed<RunAgentRequest> {
  if (!isRecord(raw)) return { ok: false, error: "run_agent input must be an object." };
  const { prompt, agent, model, effort, isolated } = raw;
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    return { ok: false, error: "run_agent needs a non-empty `prompt`." };
  }
  if (prompt.length > RUN_AGENT_PROMPT_MAX) {
    return { ok: false, error: `run_agent \`prompt\` is longer than ${RUN_AGENT_PROMPT_MAX} characters.` };
  }
  if (agent !== undefined && !isOneOf(RUN_AGENT_AGENTS, agent)) {
    return { ok: false, error: `run_agent \`agent\` must be one of: ${RUN_AGENT_AGENTS.join(", ")}.` };
  }
  if (model !== undefined && (typeof model !== "string" || !model.trim() || model.length > RUN_AGENT_MODEL_MAX)) {
    return { ok: false, error: "run_agent `model` must be a model id." };
  }
  if (effort !== undefined && !isOneOf(STUDIO_EFFORTS, effort)) {
    return { ok: false, error: `run_agent \`effort\` must be one of: ${STUDIO_EFFORTS.join(", ")}.` };
  }
  if (isolated !== undefined && typeof isolated !== "boolean") {
    return { ok: false, error: "run_agent `isolated` must be true or false." };
  }
  return {
    ok: true,
    value: {
      prompt,
      ...(agent !== undefined ? { agent } : {}),
      ...(typeof model === "string" ? { model: model.trim() } : {}),
      ...(effort !== undefined ? { effort } : {}),
      isolated: isolated === true,
    },
  };
}

/** Longest `agent_id` a wait accepts. */
export const RUN_AGENT_ID_MAX = 120;

/**
 * The one parse of a `run_agent` call, at every boundary it crosses: `agent_id`
 * alone waits for that sub-agent; anything else starts one (`parseRunAgentRequest`).
 */
export function parseRunAgentCall(raw: unknown): Parsed<RunAgentCall> {
  if (isRecord(raw) && raw.agent_id !== undefined) {
    const { agent_id: agentId } = raw;
    if (typeof agentId !== "string" || !agentId.trim() || agentId.length > RUN_AGENT_ID_MAX) {
      return { ok: false, error: "run_agent `agent_id` must be the id a start returned." };
    }
    if (["prompt", "agent", "model", "effort", "isolated"].some((field) => raw[field] !== undefined)) {
      return { ok: false, error: "run_agent takes `agent_id` alone to wait; start options go with `prompt`." };
    }
    return { ok: true, value: { agent_id: agentId.trim() } };
  }
  return parseRunAgentRequest(raw);
}

/** The one parse of an outcome crossing between workers; null for anything malformed. */
export function parseRunAgentOutcome(raw: unknown): RunAgentOutcome | null {
  if (!isRecord(raw)) return null;
  if (raw.ok === false) return typeof raw.error === "string" ? { ok: false, error: raw.error } : null;
  if (raw.ok !== true || !isRecord(raw.result)) return null;
  const { status, agent_id, text, provider, model, files_changed, starts_left, other_sub_agents } = raw.result;
  if (!isOneOf(RUN_AGENT_STATUSES, status) || typeof text !== "string" || !isOneOf(RUN_AGENT_AGENTS, provider)) {
    return null;
  }
  if (agent_id !== undefined && !isNonEmptyString(agent_id)) return null;
  if (model !== null && typeof model !== "string") return null;
  if (
    files_changed !== undefined &&
    !(Array.isArray(files_changed) && files_changed.every((f) => typeof f === "string"))
  ) {
    return null;
  }
  if (starts_left !== undefined && !(Number.isSafeInteger(starts_left) && (starts_left as number) >= 0)) return null;
  const others = other_sub_agents === undefined ? undefined : parseSubAgentStatuses(other_sub_agents);
  if (others === null) return null;
  return {
    ok: true,
    result: {
      status,
      ...(agent_id !== undefined ? { agent_id } : {}),
      text,
      provider,
      model,
      ...(files_changed !== undefined ? { files_changed } : {}),
      ...(starts_left !== undefined ? { starts_left: starts_left as number } : {}),
      ...(others !== undefined ? { other_sub_agents: others } : {}),
    },
  };
}

/** The tool result the calling agent reads. A refusal is an error result naming why; a run's own status is in the JSON. */
export function runAgentToolResult(outcome: RunAgentOutcome): {
  content: { type: "text"; text: string }[];
  isError?: boolean;
} {
  if (!outcome.ok) return { content: [{ type: "text", text: outcome.error }], isError: true };
  return { content: [{ type: "text", text: JSON.stringify(outcome.result) }] };
}
