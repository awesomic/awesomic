import {
  parseStudioPlanCreateInput,
  parseStudioPlanCreateResult,
  parseStudioPlanDeleteInput,
  parseStudioPlanUpdateInput,
  parseStudioPlanUpdateResult,
  parseTaskCreateInput,
  parseTaskCreateResultId,
  parseTaskUpdateInput,
  parseTodoWriteInput,
  type TodoItem,
} from "../api/agent-session";

/** A planning tool_use envelope paired with its tool_result output (if settled). */
export interface PlanToolUse {
  envelopeId: string;
  toolName: string;
  input: unknown;
  /** Output of the paired tool_result; undefined while the tool is still running. */
  resultOutput: unknown;
}

export interface AgentPlan {
  /** Envelope id of the first planning tool_use — the sticky anchor for the single plan card. */
  firstEnvelopeId: string | null;
  todos: readonly TodoItem[];
}

export const EMPTY_AGENT_PLAN: AgentPlan = {
  firstEnvelopeId: null,
  todos: [],
};

export interface PlanTurnEnvelope {
  id: string;
  seq: number;
  subagentId: string | null;
  content: {
    type: string;
    role?: string;
    toolName?: string;
    input?: unknown;
  };
}

export interface AgentTurnPlans {
  readonly byTurnId: ReadonlyMap<string, AgentPlan>;
  readonly turnIdByEnvelopeId: ReadonlyMap<string, string>;
  readonly latestTurnId: string | null;
}

// Tools that mutate the plan and anchor/feed the card.
const PLANNING_TOOLS = new Set(["TodoWrite", "TaskCreate", "TaskUpdate"]);
// Read-only plan queries add no todos but are folded into the plan card region
// rather than shown as standalone tool calls.
const PLAN_READ_TOOLS = new Set(["TaskGet", "TaskList"]);
const STUDIO_PLAN_CREATE_TOOL = "mcp__studio_plan__plan_create";
const STUDIO_PLAN_UPDATE_TOOL = "mcp__studio_plan__plan_update";
const STUDIO_PLAN_DELETE_TOOL = "mcp__studio_plan__plan_delete";
const STUDIO_PLAN_LIST_TOOL = "mcp__studio_plan__plan_list";
const STUDIO_PLAN_TOOLS = new Set([STUDIO_PLAN_CREATE_TOOL, STUDIO_PLAN_UPDATE_TOOL, STUDIO_PLAN_DELETE_TOOL]);
const STUDIO_PLAN_READ_TOOLS = new Set([STUDIO_PLAN_LIST_TOOL]);

/** True for any plan/todo tool — used by the transcript to fold them into one card. */
export function isPlanningToolName(name: string): boolean {
  return (
    PLANNING_TOOLS.has(name) ||
    PLAN_READ_TOOLS.has(name) ||
    STUDIO_PLAN_TOOLS.has(name) ||
    STUDIO_PLAN_READ_TOOLS.has(name)
  );
}

/**
 * Derives the plan/todo list from one contiguous planning-tool slice.
 *
 * Two shapes are supported so historical sessions keep rendering:
 *   - Legacy `TodoWrite` (≤ claude-agent-sdk 0.2.x) — each call is a full snapshot
 *     that replaces the list.
 *   - `TaskCreate` / `TaskUpdate` (0.3.x) — tasks accumulate by id; create opens a
 *     pending task, update advances it (or removes it on `deleted`).
 *
 * A slice uses one shape or the other, never both; if any TodoWrite snapshot is
 * present it wins, matching the pre-upgrade behaviour. Callers that need
 * per-user-turn isolation use `buildTurnAgentPlans`.
 */
export function buildAgentPlan(toolUses: readonly PlanToolUse[]): AgentPlan {
  const hasStudioPlanCreate = toolUses.some((use) => use.toolName === STUDIO_PLAN_CREATE_TOOL);
  if (hasStudioPlanCreate) return buildStudioPlan(toolUses);

  let firstEnvelopeId: string | null = null;
  let snapshot: readonly TodoItem[] | null = null;
  // Keyed by SDK task id (or a provisional envelope key while the create is in flight).
  const tasks = new Map<string, TodoItem>();

  for (const use of toolUses) {
    if (!PLANNING_TOOLS.has(use.toolName)) continue;
    if (firstEnvelopeId === null) firstEnvelopeId = use.envelopeId;

    if (use.toolName === "TodoWrite") {
      const parsed = parseTodoWriteInput(use.input);
      if (parsed) snapshot = parsed.todos;
      continue;
    }

    if (use.toolName === "TaskCreate") {
      const input = parseTaskCreateInput(use.input);
      if (!input) continue;
      const id = parseTaskCreateResultId(use.resultOutput) ?? `pending:${use.envelopeId}`;
      tasks.set(id, {
        content: input.subject,
        activeForm: input.activeForm ?? input.subject,
        status: "pending",
      });
      continue;
    }

    // TaskUpdate
    const upd = parseTaskUpdateInput(use.input);
    if (!upd) continue;
    const existing = tasks.get(upd.taskId);
    if (!existing) continue;
    if (upd.status === "deleted") {
      tasks.delete(upd.taskId);
      continue;
    }
    tasks.set(upd.taskId, {
      content: upd.subject ?? existing.content,
      activeForm: upd.activeForm ?? existing.activeForm,
      status: upd.status ?? existing.status,
    });
  }

  if (snapshot) return { firstEnvelopeId, todos: snapshot };
  return { firstEnvelopeId, todos: [...tasks.values()] };
}

export function buildTurnAgentPlans(
  envelopes: readonly PlanTurnEnvelope[],
  toolResults: ReadonlyMap<string, { readonly output?: unknown }>,
): AgentTurnPlans {
  const ordered = [...envelopes].sort((left, right) => left.seq - right.seq);
  const turnIdByEnvelopeId = new Map<string, string>();
  const toolUsesByTurnId = new Map<string, PlanToolUse[]>();
  let latestTurnId: string | null = null;

  for (const envelope of ordered) {
    if (envelope.content.type === "message" && envelope.content.role === "user" && !envelope.subagentId) {
      latestTurnId = envelope.id;
    }
    if (latestTurnId === null) continue;
    turnIdByEnvelopeId.set(envelope.id, latestTurnId);
    if (envelope.content.type !== "tool_use" || typeof envelope.content.toolName !== "string") continue;
    const toolUses = toolUsesByTurnId.get(latestTurnId) ?? [];
    toolUses.push({
      envelopeId: envelope.id,
      toolName: envelope.content.toolName,
      input: envelope.content.input,
      resultOutput: toolResults.get(envelope.id)?.output,
    });
    toolUsesByTurnId.set(latestTurnId, toolUses);
  }

  const byTurnId = new Map<string, AgentPlan>();
  for (const [turnId, toolUses] of toolUsesByTurnId) {
    const plan = buildAgentPlan(toolUses);
    if (plan.firstEnvelopeId !== null || plan.todos.length > 0) {
      byTurnId.set(turnId, plan);
    }
  }

  return { byTurnId, turnIdByEnvelopeId, latestTurnId };
}

export function planForEnvelope(turnPlans: AgentTurnPlans, envelopeId: string): AgentPlan {
  const turnId = turnPlans.turnIdByEnvelopeId.get(envelopeId);
  if (!turnId) return EMPTY_AGENT_PLAN;
  return turnPlans.byTurnId.get(turnId) ?? EMPTY_AGENT_PLAN;
}

export function latestTurnPlan(turnPlans: AgentTurnPlans): AgentPlan {
  if (!turnPlans.latestTurnId) return EMPTY_AGENT_PLAN;
  return turnPlans.byTurnId.get(turnPlans.latestTurnId) ?? EMPTY_AGENT_PLAN;
}

function buildStudioPlan(toolUses: readonly PlanToolUse[]): AgentPlan {
  let firstEnvelopeId: string | null = null;
  const tasks = new Map<string, TodoItem>();

  for (const use of toolUses) {
    if (!STUDIO_PLAN_TOOLS.has(use.toolName) && !STUDIO_PLAN_READ_TOOLS.has(use.toolName)) continue;
    if (firstEnvelopeId === null) firstEnvelopeId = use.envelopeId;

    if (use.toolName === STUDIO_PLAN_LIST_TOOL) continue;

    if (use.toolName === STUDIO_PLAN_CREATE_TOOL) {
      const input = parseStudioPlanCreateInput(use.input);
      if (!input) continue;
      const result = parseStudioPlanCreateResult(use.resultOutput);
      const id = result?.taskId ?? `pending:${use.envelopeId}`;
      if (result?.status === "deleted") {
        tasks.delete(id);
        continue;
      }
      tasks.set(id, {
        content: result?.subject ?? input.subject,
        activeForm: result?.activeForm ?? input.activeForm ?? input.subject,
        status: normalizeTodoStatus(result?.status) ?? "pending",
      });
      continue;
    }

    if (use.toolName === STUDIO_PLAN_DELETE_TOOL) {
      const input = parseStudioPlanDeleteInput(use.input);
      if (input) tasks.delete(input.taskId);
      continue;
    }

    const input = parseStudioPlanUpdateInput(use.input);
    if (!input) continue;
    const result = parseStudioPlanUpdateResult(use.resultOutput);
    const taskId = result?.taskId ?? input.taskId;
    const status = result?.status ?? input.status;
    if (status === "deleted") {
      tasks.delete(taskId);
      continue;
    }
    const existing = tasks.get(taskId);
    if (!existing) continue;
    tasks.set(taskId, {
      content: result?.subject ?? input.subject ?? existing.content,
      activeForm: result?.activeForm ?? input.activeForm ?? existing.activeForm,
      status: normalizeTodoStatus(status) ?? existing.status,
    });
  }

  return { firstEnvelopeId, todos: [...tasks.values()] };
}

function normalizeTodoStatus(
  status: "pending" | "in_progress" | "completed" | "deleted" | undefined,
): TodoItem["status"] | null {
  if (status === "pending" || status === "in_progress" || status === "completed") return status;
  return null;
}
