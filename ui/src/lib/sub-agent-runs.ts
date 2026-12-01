import type { AgentEventEnvelope, AgentProvider } from "../api/agent-session";
import { agentFusionModelLabel, fusionProviderOfSubagentId } from "./agent-fusion-ui";
import { isStoppedSubAgent } from "./sub-agent-status";

/**
 * One `run_agent` child as the chat shows it: a card in the parent's activity
 * stream, built from the child's `sub_agent` lifecycle events and every event
 * it streamed (all carry its `subagentId`). Fusion children (`codex-…` /
 * `claude-…` ids) keep their own timeline and are not built here.
 */
export interface SubAgentRun {
  subagentId: string;
  /** The mark to show; Cursor routes keep the Codex mark (see `AGENT_PROVIDER_LOGOS`). */
  provider: AgentProvider;
  agentName: string;
  modelLabel: string | null;
  status: "running" | "completed" | "failed" | "stopped";
  failureCause: string | null;
  startedAtMs: number | null;
  /** When the terminal lifecycle event landed; null while running. */
  endedAtMs: number | null;
  /** The child's own steps, without its lifecycle events, in stream order. */
  steps: readonly AgentEventEnvelope[];
  finalAnswer: string | null;
  /** The message `finalAnswer` came from, so a card can draw it apart from the steps. */
  finalEnvelope: AgentEventEnvelope | null;
  /** Every envelope of this run (lifecycle included), for membership checks. */
  envelopes: readonly AgentEventEnvelope[];
}

/** Mirrors `AGENT_DISPLAY_NAMES` in `worker-engine/src/agent/agent-call/runner.ts`. */
const PROVIDER_BY_AGENT_NAME: Record<string, AgentProvider> = {
  claude: "claude",
  codex: "codex",
  cursor: "cursor",
  opencode: "opencode",
};

function envelopeSubagentId(envelope: AgentEventEnvelope): string | null {
  if (envelope.subagentId) return envelope.subagentId;
  const payload = envelope.content;
  return "subagentId" in payload && typeof payload.subagentId === "string" ? payload.subagentId : null;
}

function timeMs(value: string): number | null {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function buildSubAgentRuns(envelopes: readonly AgentEventEnvelope[]): SubAgentRun[] {
  const bySubagent = new Map<string, AgentEventEnvelope[]>();
  for (const envelope of envelopes) {
    const subagentId = envelopeSubagentId(envelope);
    if (!subagentId || fusionProviderOfSubagentId(subagentId)) continue;
    const list = bySubagent.get(subagentId);
    if (list) list.push(envelope);
    else bySubagent.set(subagentId, [envelope]);
  }

  const runs: SubAgentRun[] = [];
  for (const [subagentId, members] of bySubagent) {
    const lifecycle = members.flatMap((envelope) =>
      envelope.content.type === "sub_agent" ? [{ envelope, payload: envelope.content }] : [],
    );
    // Only a child with a lifecycle event is a run; other subagent-tagged rows
    // (a provider's own Task helper) keep rendering inline.
    const first = lifecycle[0];
    if (!first) continue;
    // A run_agent child names its runtime (Claude, Codex, …) and model; a provider's own
    // Task helper or background task names only its job, and keeps its legacy rows.
    const isRunAgentChild = lifecycle.some(
      ({ payload }) =>
        payload.model !== undefined ||
        payload.executionProvider !== undefined ||
        Object.hasOwn(PROVIDER_BY_AGENT_NAME, payload.agentName.toLowerCase()),
    );
    if (!isRunAgentChild) continue;
    const terminal = [...lifecycle].reverse().find(({ payload }) => payload.kind !== "started") ?? null;
    const latest = lifecycle.at(-1) ?? first;
    const provider =
      latest.payload.executionProvider ?? PROVIDER_BY_AGENT_NAME[latest.payload.agentName.toLowerCase()] ?? "claude";
    const model = latest.payload.model ?? latest.payload.executionModel ?? null;
    let status: SubAgentRun["status"] = "running";
    if (terminal?.payload.kind === "completed") status = "completed";
    else if (terminal && isStoppedSubAgent(terminal.payload)) status = "stopped";
    else if (terminal?.payload.kind === "errored") status = "failed";
    const steps = members.filter((envelope) => envelope.content.type !== "sub_agent");
    let finalAnswer: string | null = null;
    let finalEnvelope: AgentEventEnvelope | null = null;
    for (let index = steps.length - 1; index >= 0; index -= 1) {
      const payload = steps[index]?.content;
      // A tool call after a message means the message was mid-run narration, not the reply (unless the child completed).
      if (payload?.type === "tool_use" && status !== "completed") break;
      if (payload?.type === "message" && payload.role === "assistant" && payload.text.trim()) {
        finalAnswer = payload.text.trim();
        finalEnvelope = steps[index] ?? null;
        break;
      }
    }
    runs.push({
      subagentId,
      provider,
      agentName: latest.payload.agentName || subagentId,
      modelLabel: model ? agentFusionModelLabel(model) : null,
      status,
      failureCause: status === "failed" ? (terminal?.payload.failureCause ?? null) : null,
      startedAtMs: timeMs(first.envelope.createdAt),
      endedAtMs: terminal ? timeMs(terminal.envelope.createdAt) : null,
      steps,
      finalAnswer,
      finalEnvelope,
      envelopes: members,
    });
  }
  return runs;
}
