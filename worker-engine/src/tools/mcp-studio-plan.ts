/**
 * MCP Studio Plan server.
 *
 * First-party planning tools for the provider-agnostic in-chat Plan card. The
 * transcript remains the durable source of truth; this process only keeps an
 * in-memory map so models can call plan_list during the current process.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  STUDIO_PLAN_TOOL_NAMES,
  StudioPlanCreateInputSchema,
  StudioPlanDeleteInputSchema,
  type StudioPlanTaskStatus,
  StudioPlanUpdateInputSchema,
} from "@/agent/capabilities/studio-plan-tool.ts";
import { createStudioMcpServer } from "@/agent/capabilities/tool-argument-guide.ts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
type PlanTask = {
  task_id: string;
  subject: string;
  active_form: string;
  description?: string;
  status: StudioPlanTaskStatus;
};

function text(body: unknown, isError = false): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(body) }], ...(isError ? { isError: true } : {}) };
}

async function runTool(fn: () => unknown): Promise<ToolResult> {
  try {
    return text(fn());
  } catch (error) {
    return text({ error: error instanceof Error ? error.message : String(error) }, true);
  }
}

/** Builds the server; exported so a test can read the tool listing a model sees. */
export function createStudioPlanMcpServer(): McpServer {
  let nextTaskId = 1;
  const tasks = new Map<string, PlanTask>();
  const server = createStudioMcpServer({
    name: "awesomic-studio-plan",
    version: "1.0.0",
  });

  server.registerTool(
    STUDIO_PLAN_TOOL_NAMES.create,
    {
      description:
        "Add one step to the Plan card the user sees in chat, passing subject. Keywords: plan, steps, todo, to-do list, checklist, task list, progress, roadmap. For non-trivial work, call plan_list first, then call this once per missing concrete step (3-7 active steps in total). Returns the step's task_id for plan_update and plan_delete.",
      inputSchema: StudioPlanCreateInputSchema,
    },
    (args) =>
      runTool(() => {
        const taskId = String(nextTaskId++);
        const task: PlanTask = {
          task_id: taskId,
          subject: args.subject,
          active_form: args.active_form ?? args.subject,
          ...(args.description ? { description: args.description } : {}),
          status: "pending",
        };
        tasks.set(taskId, task);
        return task;
      }),
  );

  server.registerTool(
    STUDIO_PLAN_TOOL_NAMES.update,
    {
      description:
        "Change one Plan card step: set its status or reword its subject or active_form. Keywords: mark done, check off, complete a step, start a step, progress update. Set in_progress when you start a step and completed when it is done; before your final reply, mark every finished step completed so the card matches the work.",
      inputSchema: StudioPlanUpdateInputSchema,
    },
    (args) =>
      runTool(() => {
        const existing = tasks.get(args.task_id);
        const status = args.status ?? existing?.status ?? "pending";
        if (status === "deleted") {
          tasks.delete(args.task_id);
          return { task_id: args.task_id, status };
        }
        const task: PlanTask = {
          task_id: args.task_id,
          subject: args.subject ?? existing?.subject ?? args.task_id,
          active_form: args.active_form ?? existing?.active_form ?? args.subject ?? args.task_id,
          ...(existing?.description ? { description: existing.description } : {}),
          status,
        };
        tasks.set(args.task_id, task);
        return {
          task_id: task.task_id,
          status: task.status,
          subject: task.subject,
          active_form: task.active_form,
        };
      }),
  );

  server.tool(
    STUDIO_PLAN_TOOL_NAMES.list,
    "List the Plan card steps created in this agent process, with task_id, status, and subject. Keywords: current plan, my steps, what is left, remaining tasks, progress. Call it before plan_create so you do not add duplicate steps. Steps from earlier turns may be missing here; the Plan card itself is rebuilt from the chat history.",
    {},
    () =>
      runTool(() => ({
        tasks: [...tasks.values()],
        note: "Historical plan state is reconstructed from transcript tool events; this list is only in-process.",
      })),
  );

  server.registerTool(
    STUDIO_PLAN_TOOL_NAMES.delete,
    {
      description:
        "Remove one step from the Plan card by the task_id plan_create returned. Keywords: remove a step, drop a task, stale step, clean up the plan. Delete steps that no longer apply so the card shows only the work that is real.",
      inputSchema: StudioPlanDeleteInputSchema,
    },
    (args) =>
      runTool(() => {
        tasks.delete(args.task_id);
        return { task_id: args.task_id, status: "deleted" };
      }),
  );

  return server;
}

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await createStudioPlanMcpServer().connect(transport);
  console.error("MCP Studio Plan server started on stdio");
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error("Failed to start MCP Studio Plan server:", error);
    process.exit(1);
  });
}
