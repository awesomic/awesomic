import { describe, expect, it } from "bun:test";
import {
  buildAgentPlan,
  buildTurnAgentPlans,
  latestTurnPlan,
  type PlanToolUse,
  type PlanTurnEnvelope,
  planForEnvelope,
} from "../agent-task-plan";

function create(envelopeId: string, subject: string, id: number | null, activeForm?: string): PlanToolUse {
  return {
    envelopeId,
    toolName: "TaskCreate",
    input: { subject, description: `do ${subject}`, ...(activeForm ? { activeForm } : {}) },
    resultOutput: id === null ? undefined : `Task #${id} created successfully: ${subject}`,
  };
}

function update(envelopeId: string, taskId: string, status: string, subject?: string): PlanToolUse {
  return {
    envelopeId,
    toolName: "TaskUpdate",
    input: { taskId, status, ...(subject ? { subject } : {}) },
    resultOutput: `Updated task #${taskId} status`,
  };
}

function studioCreate(envelopeId: string, subject: string, taskId: string | null, activeForm?: string): PlanToolUse {
  return {
    envelopeId,
    toolName: "mcp__studio_plan__plan_create",
    input: { subject, activeForm: activeForm ?? subject },
    resultOutput:
      taskId === null
        ? undefined
        : JSON.stringify({ task_id: taskId, subject, active_form: activeForm ?? subject, status: "pending" }),
  };
}

function studioCreateEnvelope(envelopeId: string, subject: string, taskId: string): PlanToolUse {
  return {
    envelopeId,
    toolName: "mcp__studio_plan__plan_create",
    input: { subject, activeForm: subject },
    resultOutput: {
      content: [{ type: "text", text: JSON.stringify({ task_id: taskId, subject, active_form: subject }) }],
    },
  };
}

function studioUpdate(
  envelopeId: string,
  taskId: string,
  status: string,
  subject?: string,
  activeForm?: string,
): PlanToolUse {
  return {
    envelopeId,
    toolName: "mcp__studio_plan__plan_update",
    input: {
      taskId,
      status,
      ...(subject ? { subject } : {}),
      ...(activeForm ? { activeForm } : {}),
    },
    resultOutput: JSON.stringify({ task_id: taskId, status }),
  };
}

describe("buildAgentPlan — Task tools (claude-agent-sdk 0.3.x)", () => {
  it("accumulates TaskCreate calls into pending todos in creation order", () => {
    const plan = buildAgentPlan([create("e1", "Research", 1), create("e2", "Draft", 2), create("e3", "Review", 3)]);
    expect(plan.firstEnvelopeId).toBe("e1");
    expect(plan.todos).toEqual([
      { content: "Research", activeForm: "Research", status: "pending" },
      { content: "Draft", activeForm: "Draft", status: "pending" },
      { content: "Review", activeForm: "Review", status: "pending" },
    ]);
  });

  it("advances task status by id from TaskUpdate", () => {
    const plan = buildAgentPlan([
      create("e1", "Research", 1),
      create("e2", "Draft", 2),
      update("e3", "1", "in_progress"),
      update("e4", "1", "completed"),
      update("e5", "2", "in_progress"),
    ]);
    expect(plan.todos).toEqual([
      { content: "Research", activeForm: "Research", status: "completed" },
      { content: "Draft", activeForm: "Draft", status: "in_progress" },
    ]);
  });

  it("removes a task when TaskUpdate sets status deleted", () => {
    const plan = buildAgentPlan([create("e1", "Research", 1), create("e2", "Draft", 2), update("e3", "2", "deleted")]);
    expect(plan.todos).toEqual([{ content: "Research", activeForm: "Research", status: "pending" }]);
  });

  it("uses provided activeForm and lets TaskUpdate override subject", () => {
    const plan = buildAgentPlan([
      create("e1", "Research", 1, "Researching"),
      update("e2", "1", "in_progress", "Deep research"),
    ]);
    expect(plan.todos).toEqual([{ content: "Deep research", activeForm: "Researching", status: "in_progress" }]);
  });

  it("renders an in-flight TaskCreate (no result yet) as pending", () => {
    const plan = buildAgentPlan([create("e1", "Research", null)]);
    expect(plan.firstEnvelopeId).toBe("e1");
    expect(plan.todos).toEqual([{ content: "Research", activeForm: "Research", status: "pending" }]);
  });

  it("supports the legacy TodoWrite snapshot tool (pre-upgrade sessions)", () => {
    const plan = buildAgentPlan([
      {
        envelopeId: "e1",
        toolName: "TodoWrite",
        input: {
          todos: [
            { content: "A", status: "completed", activeForm: "Doing A" },
            { content: "B", status: "in_progress", activeForm: "Doing B" },
          ],
        },
        resultOutput: "ok",
      },
    ]);
    expect(plan.firstEnvelopeId).toBe("e1");
    expect(plan.todos).toEqual([
      { content: "A", status: "completed", activeForm: "Doing A" },
      { content: "B", status: "in_progress", activeForm: "Doing B" },
    ]);
  });

  it("ignores non-planning tools", () => {
    const plan = buildAgentPlan([
      { envelopeId: "e1", toolName: "Read", input: { file_path: "x" }, resultOutput: "..." },
      create("e2", "Research", 1),
    ]);
    expect(plan.firstEnvelopeId).toBe("e2");
    expect(plan.todos).toHaveLength(1);
  });
});

describe("buildAgentPlan — Studio Plan MCP tools", () => {
  it("folds the camelCase Studio Plan payloads produced by the SSE boundary", () => {
    const plan = buildAgentPlan([
      {
        envelopeId: "e1",
        toolName: "mcp__studio_plan__plan_create",
        input: { subject: "Research", activeForm: "Researching" },
        resultOutput: {
          taskId: "1",
          subject: "Research",
          activeForm: "Researching",
          status: "pending",
        },
      },
      {
        envelopeId: "e2",
        toolName: "mcp__studio_plan__plan_update",
        input: { taskId: "1", status: "completed" },
        resultOutput: { taskId: "1", status: "completed" },
      },
    ]);

    expect(plan.todos).toEqual([{ content: "Research", activeForm: "Researching", status: "completed" }]);
  });

  it("creates Studio Plan rows from structured plan_create output", () => {
    const plan = buildAgentPlan([studioCreate("e1", "Research", "1", "Researching"), studioCreate("e2", "Draft", "2")]);
    expect(plan.firstEnvelopeId).toBe("e1");
    expect(plan.todos).toEqual([
      { content: "Research", activeForm: "Researching", status: "pending" },
      { content: "Draft", activeForm: "Draft", status: "pending" },
    ]);
  });

  it("advances Studio Plan status via plan_update", () => {
    const plan = buildAgentPlan([
      studioCreate("e1", "Research", "1"),
      studioCreate("e2", "Draft", "2"),
      studioUpdate("e3", "1", "in_progress", "Deep research", "Researching deeply"),
      studioUpdate("e4", "1", "completed"),
    ]);
    expect(plan.todos).toEqual([
      { content: "Deep research", activeForm: "Researching deeply", status: "completed" },
      { content: "Draft", activeForm: "Draft", status: "pending" },
    ]);
  });

  it("uses the task id from the MCP envelope returned by the Studio Plan server", () => {
    const plan = buildAgentPlan([studioCreateEnvelope("e1", "Research", "1"), studioUpdate("e2", "1", "completed")]);
    expect(plan.todos).toEqual([{ content: "Research", activeForm: "Research", status: "completed" }]);
  });

  it("renders in-flight Studio plan_create with a provisional id", () => {
    const plan = buildAgentPlan([studioCreate("e1", "Research", null)]);
    expect(plan.firstEnvelopeId).toBe("e1");
    expect(plan.todos).toEqual([{ content: "Research", activeForm: "Research", status: "pending" }]);
  });

  it("removes rows via plan_delete and plan_update deleted", () => {
    const plan = buildAgentPlan([
      studioCreate("e1", "Research", "1"),
      studioCreate("e2", "Draft", "2"),
      studioCreate("e3", "Review", "3"),
      { envelopeId: "e4", toolName: "mcp__studio_plan__plan_delete", input: { taskId: "2" }, resultOutput: "{}" },
      studioUpdate("e5", "3", "deleted"),
    ]);
    expect(plan.todos).toEqual([{ content: "Research", activeForm: "Research", status: "pending" }]);
  });

  it("folds plan_list without adding rows", () => {
    const plan = buildAgentPlan([
      {
        envelopeId: "e0",
        toolName: "mcp__studio_plan__plan_list",
        input: {},
        resultOutput: JSON.stringify({ tasks: [] }),
      },
      studioCreate("e1", "Research", "1"),
    ]);
    expect(plan.firstEnvelopeId).toBe("e0");
    expect(plan.todos).toEqual([{ content: "Research", activeForm: "Research", status: "pending" }]);
  });

  it("prefers Studio Plan rows over legacy Task tools in mixed sessions", () => {
    const plan = buildAgentPlan([
      create("e1", "Legacy research", 1),
      update("e2", "1", "completed"),
      studioCreate("e3", "Studio research", "1"),
      studioUpdate("e4", "1", "in_progress"),
    ]);
    expect(plan.firstEnvelopeId).toBe("e3");
    expect(plan.todos).toEqual([{ content: "Studio research", activeForm: "Studio research", status: "in_progress" }]);
  });

  it("does not let a Studio plan_list read suppress legacy Task rows before a Studio create", () => {
    const plan = buildAgentPlan([
      create("e1", "Legacy research", 1),
      {
        envelopeId: "e2",
        toolName: "mcp__studio_plan__plan_list",
        input: {},
        resultOutput: JSON.stringify({ tasks: [] }),
      },
    ]);
    expect(plan.firstEnvelopeId).toBe("e1");
    expect(plan.todos).toEqual([{ content: "Legacy research", activeForm: "Legacy research", status: "pending" }]);
  });
});

function turnEnv(
  seq: number,
  content: PlanTurnEnvelope["content"],
  subagentId: string | null = null,
): PlanTurnEnvelope {
  return { id: `env-${seq}`, seq, subagentId, content };
}

function resultMap(entries: Array<[string, unknown]>): Map<string, { output: unknown }> {
  return new Map(entries.map(([id, output]) => [id, { output }]));
}

describe("buildTurnAgentPlans", () => {
  it("keeps completed Cursor Studio Plan updates on the previous turn", () => {
    const cursorResult = (payload: Record<string, unknown>) => ({
      success: {
        content: [{ text: { text: JSON.stringify(payload) } }],
        isError: false,
      },
    });
    const envelopes = [
      turnEnv(1, { type: "message", role: "user" }),
      turnEnv(2, {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        input: { subject: "First checkpoint", activeForm: "Creating first checkpoint" },
      }),
      turnEnv(3, {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        input: { subject: "Second checkpoint", activeForm: "Creating second checkpoint" },
      }),
      turnEnv(4, {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_update",
        input: { taskId: "1", status: "completed" },
      }),
      turnEnv(5, {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_update",
        input: { taskId: "2", status: "completed" },
      }),
      turnEnv(6, { type: "message", role: "assistant" }),
      turnEnv(7, { type: "message", role: "user" }),
    ];
    const plans = buildTurnAgentPlans(
      envelopes,
      resultMap([
        [
          "env-2",
          cursorResult({
            task_id: "1",
            subject: "First checkpoint",
            active_form: "Creating first checkpoint",
            status: "pending",
          }),
        ],
        [
          "env-3",
          cursorResult({
            task_id: "2",
            subject: "Second checkpoint",
            active_form: "Creating second checkpoint",
            status: "pending",
          }),
        ],
        ["env-4", cursorResult({ task_id: "1", status: "completed" })],
        ["env-5", cursorResult({ task_id: "2", status: "completed" })],
      ]),
    );

    expect(planForEnvelope(plans, "env-2").todos).toEqual([
      { content: "First checkpoint", activeForm: "Creating first checkpoint", status: "completed" },
      { content: "Second checkpoint", activeForm: "Creating second checkpoint", status: "completed" },
    ]);
    expect(latestTurnPlan(plans).todos).toEqual([]);
  });

  it("keeps a completed Studio Plan on the first turn when a second prompt has no plan yet", () => {
    const envelopes = [
      turnEnv(1, { type: "message", role: "user" }),
      turnEnv(2, {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        input: { subject: "Draft hero", activeForm: "Drafting hero" },
      }),
      turnEnv(3, { type: "message", role: "assistant" }),
      turnEnv(4, { type: "lifecycle" }),
      turnEnv(5, { type: "message", role: "user" }),
    ];
    const plans = buildTurnAgentPlans(
      envelopes,
      resultMap([
        [
          "env-2",
          JSON.stringify({
            task_id: "1",
            subject: "Draft hero",
            active_form: "Drafting hero",
            status: "completed",
          }),
        ],
      ]),
    );

    expect(plans.latestTurnId).toBe("env-5");
    expect(latestTurnPlan(plans).todos).toEqual([]);
    expect(planForEnvelope(plans, "env-2").todos).toEqual([
      { content: "Draft hero", activeForm: "Drafting hero", status: "completed" },
    ]);
  });

  it("does not merge Studio Plan tasks from two user turns", () => {
    const envelopes = [
      turnEnv(1, { type: "message", role: "user" }),
      turnEnv(2, {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        input: { subject: "Draft hero", activeForm: "Drafting hero" },
      }),
      turnEnv(3, { type: "message", role: "assistant" }),
      turnEnv(4, { type: "message", role: "user" }),
      turnEnv(5, {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        input: { subject: "Draft footer", activeForm: "Drafting footer" },
      }),
    ];
    const plans = buildTurnAgentPlans(
      envelopes,
      resultMap([
        [
          "env-2",
          JSON.stringify({
            task_id: "1",
            subject: "Draft hero",
            active_form: "Drafting hero",
            status: "completed",
          }),
        ],
        [
          "env-5",
          JSON.stringify({
            task_id: "1",
            subject: "Draft footer",
            active_form: "Drafting footer",
            status: "in_progress",
          }),
        ],
      ]),
    );

    expect(planForEnvelope(plans, "env-2").todos).toEqual([
      { content: "Draft hero", activeForm: "Drafting hero", status: "completed" },
    ]);
    expect(latestTurnPlan(plans).todos).toEqual([
      { content: "Draft footer", activeForm: "Drafting footer", status: "in_progress" },
    ]);
    expect(latestTurnPlan(plans).firstEnvelopeId).toBe("env-5");
  });

  it("partitions legacy TodoWrite snapshots by root user turn", () => {
    const envelopes = [
      turnEnv(1, { type: "message", role: "user" }),
      turnEnv(2, {
        type: "tool_use",
        toolName: "TodoWrite",
        input: { todos: [{ content: "A", status: "completed", activeForm: "Doing A" }] },
      }),
      turnEnv(3, { type: "message", role: "user" }),
      turnEnv(4, {
        type: "tool_use",
        toolName: "TodoWrite",
        input: { todos: [{ content: "B", status: "in_progress", activeForm: "Doing B" }] },
      }),
    ];
    const plans = buildTurnAgentPlans(envelopes, new Map());

    expect(planForEnvelope(plans, "env-2").todos).toEqual([
      { content: "A", status: "completed", activeForm: "Doing A" },
    ]);
    expect(latestTurnPlan(plans).todos).toEqual([{ content: "B", status: "in_progress", activeForm: "Doing B" }]);
  });

  it("partitions legacy TaskCreate lists by root user turn", () => {
    const envelopes = [
      turnEnv(1, { type: "message", role: "user" }),
      turnEnv(2, {
        type: "tool_use",
        toolName: "TaskCreate",
        input: { subject: "Research", description: "do Research" },
      }),
      turnEnv(3, { type: "message", role: "user" }),
      turnEnv(4, {
        type: "tool_use",
        toolName: "TaskCreate",
        input: { subject: "Draft", description: "do Draft" },
      }),
    ];
    const plans = buildTurnAgentPlans(
      envelopes,
      resultMap([
        ["env-2", "Task #1 created successfully: Research"],
        ["env-4", "Task #1 created successfully: Draft"],
      ]),
    );

    expect(planForEnvelope(plans, "env-2").todos).toEqual([
      { content: "Research", activeForm: "Research", status: "pending" },
    ]);
    expect(latestTurnPlan(plans).todos).toEqual([{ content: "Draft", activeForm: "Draft", status: "pending" }]);
    expect(latestTurnPlan(plans).firstEnvelopeId).toBe("env-4");
  });

  it("does not start a new plan turn on a subagent user message", () => {
    const envelopes = [
      turnEnv(1, { type: "message", role: "user" }),
      turnEnv(2, { type: "message", role: "user" }, "subagent-1"),
      turnEnv(3, {
        type: "tool_use",
        toolName: "TaskCreate",
        input: { subject: "Research", description: "do Research" },
      }),
    ];
    const plans = buildTurnAgentPlans(envelopes, resultMap([["env-3", "Task #1 created successfully: Research"]]));

    expect(plans.latestTurnId).toBe("env-1");
    expect(planForEnvelope(plans, "env-3").todos).toEqual([
      { content: "Research", activeForm: "Research", status: "pending" },
    ]);
  });
});
