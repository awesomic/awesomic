/**
 * Inline `schedule` MCP server — lets the chat agent create and manage
 * scheduled runs in natural language. Claude uses an inline createSdkMcpServer
 * injected per turn; Codex uses the stdio wrapper in src/tools/mcp-schedule.ts.
 * Both transports resolve the acting user from the turn's author, then
 * call the one scheduling store (same data layer as the daemon + HTTP routes
 * — no parallel logic).
 *
 * Capability classes (advisory — see schedule-management SKILL.md, which
 * mandates ask_user_question confirmation before create/update/delete since the
 * inline tool guard does not hard-gate MCP tools): read = list/get_runs;
 * schedule = create/update/pause/delete.
 */

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { AgentSession } from "@/agent/session.ts";
import { resolveTurnActor } from "@/agent/turn-author-actor.ts";
import type { PgPool } from "@/db/pool.ts";
import { DEFAULT_SCHEDULE_MODEL, SCHEDULE_PROVIDERS_ENUM, type ScheduleProvider } from "@/scheduling/model-config.ts";
import {
  assertCanScheduleInProject,
  filterViewableSchedules,
  loadScheduleForActor,
  type ScheduleActor,
} from "@/scheduling/schedule-access.ts";
import type { ScheduledRunRow, SchedulingStore } from "@/scheduling/scheduling-service.ts";
import { ValidationError } from "@/shared/index.ts";
import { guideSdkTool } from "./tool-argument-guide.ts";

export const SOMIC_SCHEDULE_MCP_SERVER = "schedule";

/** `schedule_get_runs` page size: the handler clamps into range, so an over-cap ask gets the newest runs that fit. */
export const SCHEDULE_RUNS_DEFAULT = 10;
export const SCHEDULE_RUNS_MAX = 50;
export const SCHEDULE_RUNS_LIMIT_DESCRIPTION = `How many recent runs to return. Default ${SCHEDULE_RUNS_DEFAULT}; at most ${SCHEDULE_RUNS_MAX} come back.`;

export const SCHEDULE_TOOL_NAMES = {
  create: "schedule_create",
  list: "schedule_list",
  update: "schedule_update",
  pause: "schedule_pause",
  delete: "schedule_delete",
  getRuns: "schedule_get_runs",
} as const;

/** Fully-qualified tool names for the allowedTools list. */
export const SOMIC_SCHEDULE_TOOL_NAMES: readonly string[] = Object.values(SCHEDULE_TOOL_NAMES).map(
  (n) => `mcp__${SOMIC_SCHEDULE_MCP_SERVER}__${n}`,
);

/** Capability class per tool — drives permission policy (read = always_allow, schedule = always_ask). */
export const SCHEDULE_TOOL_CAPABILITY_CLASS: Record<string, "read" | "schedule"> = {
  [SCHEDULE_TOOL_NAMES.list]: "read",
  [SCHEDULE_TOOL_NAMES.getRuns]: "read",
  [SCHEDULE_TOOL_NAMES.create]: "schedule",
  [SCHEDULE_TOOL_NAMES.update]: "schedule",
  [SCHEDULE_TOOL_NAMES.pause]: "schedule",
  [SCHEDULE_TOOL_NAMES.delete]: "schedule",
};

/**
 * Tool and argument text shared by both transports: the inline server below and
 * the stdio server in src/tools/mcp-schedule.ts. One copy, so an agent reads the
 * same guidance whichever provider lane its turn runs on.
 */
export const SCHEDULE_TOOL_DESCRIPTIONS = {
  create:
    "Create a scheduled agent run for this project: its prompt runs as a new agent turn once or on repeat. Keywords: schedule, recurring, every morning, daily, weekly, monthly, cron, remind me, automate, run later. Each run is a full agent turn and uses credits. ALWAYS confirm the cadence, time, timezone, model, effort, and prompt with the user before calling.",
  list: "List this team's scheduled runs the user can see, with id, title, timing, timezone, model, status, next run, and run count. Keywords: my schedules, scheduled tasks, automations, recurring runs, what is scheduled. Use it to find a schedule's id for the other schedule tools.",
  update:
    "Change a scheduled run's title, prompt, timing, timezone, run limit, provider, model, or effort. Keywords: reschedule, change the time, edit the schedule, edit the automation. Confirm changes with the user first. Find the id with schedule_list.",
  pause:
    "Pause a scheduled run so it stops firing until resumed. Keywords: pause, stop for now, hold, turn off the schedule. Find the id with schedule_list; to remove a schedule for good, use schedule_delete.",
  delete:
    "Delete a scheduled run together with its run history. Keywords: delete the schedule, cancel the automation, remove it, stop it for good. Confirm with the user first: this cannot be undone; to stop it only for now, use schedule_pause.",
  getRuns:
    "Show recent executions of a scheduled run: time, status, model, cost, tokens, and any error. Keywords: run history, did it run, logs, why did it fail, how much did it cost. Use this to analyze logs. Find the id with schedule_list.",
} as const;

/** Argument text both transports share; `timezone` and `recurrence` keep their inline text in each copy. */
export const SCHEDULE_ARGUMENT_DESCRIPTIONS = {
  id: "schedule id from schedule_list",
  maxRuns: "stop after N runs (for 'a few times')",
  model: `default ${DEFAULT_SCHEDULE_MODEL} unless the user requests another model; with only \`provider\` set, that provider's default`,
  limit: SCHEDULE_RUNS_LIMIT_DESCRIPTION,
  prompt: "the instruction the agent runs each time it fires, at most 10000 characters",
  newPrompt: "new instruction the agent runs each time it fires, at most 10000 characters",
} as const;

export interface ScheduleToolRuntime {
  pool: PgPool;
  service: SchedulingStore;
  /** The user message of this turn: its author is whose schedules the tools reach. */
  currentMessageId: string;
}

const recurrenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("once"), runAt: z.string().describe("ISO 8601 datetime") }),
  z.object({ kind: z.literal("interval"), everyMinutes: z.number().int().positive().describe("min 15") }),
  z.object({ kind: z.literal("daily"), hour: z.number().int(), minute: z.number().int() }),
  z.object({
    kind: z.literal("weekly"),
    days: z.array(z.number().int()).describe("0=Sun .. 6=Sat"),
    hour: z.number().int(),
    minute: z.number().int(),
  }),
  z.object({ kind: z.literal("monthly"), day: z.number().int(), hour: z.number().int(), minute: z.number().int() }),
  z.object({
    kind: z.literal("cron"),
    expression: z
      .string()
      .min(1)
      .max(120)
      .describe(
        "standard 5-field cron 'minute hour day-of-month month day-of-week' in `timezone`, e.g. '0 9 * * 1-5'; runs at least 15 min apart",
      ),
  }),
]);

function text(body: string) {
  return { content: [{ type: "text" as const, text: body }] };
}

function describeSchedule(s: ScheduledRunRow): string {
  const next = s.next_run_at ? s.next_run_at.toISOString() : "—";
  return `• ${s.title} [${s.id}] — ${JSON.stringify(s.recurrence)} ${s.timezone} · model=${s.model} · effort=${s.reasoning_effort} · status=${s.status} · next=${next} · runs=${s.run_count}`;
}

/**
 * One line of failure text for a schedule tool call, shared by both transports.
 *
 * A `ValidationError`'s `fields` carry the REMEDY, and the HTTP door returns
 * them: refusing a fixed-tier model says "reasoning_effort is fixed for this
 * model" and then, in the field, "Kimi K3 always runs at xhigh; omit
 * reasoning_effort or send xhigh". Both tool transports rendered only
 * `err.message`, so the agent was told the request was wrong and never told
 * what to send instead — a dead end it can only guess its way out of. Appending
 * the fields is what makes the tool doors carry the same copy as the HTTP one.
 */
export function scheduleToolErrorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const details = err instanceof ValidationError ? Object.values(err.fields).filter(Boolean) : [];
  return details.length === 0 ? `Error: ${message}` : `Error: ${message} — ${details.join("; ")}`;
}

/**
 * A failed schedule tool call. `isError` is not decoration: it rides the MCP
 * result onto the persisted `tool_result` envelope
 * (`agent_messages.content->>'isError'`), which is the only signal the admin
 * error KPI and the chat-health page count (`admin-errors.ts`,
 * `admin-chat-health.ts`). A failure returned as plain text is invisible there.
 */
function errText(err: unknown): ToolText {
  return {
    content: [{ type: "text" as const, text: scheduleToolErrorText(err) }],
    isError: true,
  };
}

type ToolText = { content: { type: "text"; text: string }[]; isError?: boolean };

/**
 * Pure handler logic, decoupled from the SDK `tool()` transport so it is unit
 * testable without spinning up an MCP server. The SDK validates args against
 * the schemas below before calling these.
 */
export function createScheduleHandlers(runtime: ScheduleToolRuntime, session: Pick<AgentSession, "id" | "task_id">) {
  /**
   * The person who sent this turn acts (`resolveTurnActor`), with the global
   * role and the team role read from `users` and `memberships` — never from
   * tool input, and never the chat's creator: a teammate's turn in someone
   * else's chat manages only what that teammate may. An actor who is not a
   * member of the chat's team keeps no team authority.
   */
  async function actor(): Promise<{ teamId: string; projectId: string | null; access: ScheduleActor }> {
    const r = await runtime.pool.query<{ team_id: string | null; project_id: string | null }>(
      `SELECT t.team_id, t.project_id FROM tasks t WHERE t.id = $1`,
      [session.task_id],
    );
    const teamId = r.rows[0]?.team_id ?? null;
    if (!teamId) throw new Error("schedules can only be managed inside a team chat");
    const turnActor = await resolveTurnActor(runtime.pool, {
      taskId: session.task_id,
      sessionId: session.id,
      messageId: runtime.currentMessageId,
    });
    if (!turnActor) throw new Error("schedules can only be managed from a message a signed-in teammate sent");
    return {
      teamId,
      projectId: r.rows[0]?.project_id ?? null,
      access: {
        userId: turnActor.userId,
        userRole: turnActor.userRole,
        teamId: turnActor.teamRole ? teamId : null,
        teamRole: turnActor.teamRole,
      },
    };
  }

  async function scheduleFor(id: string, need: "view" | "manage" | "stop"): Promise<ScheduledRunRow> {
    const { access } = await actor();
    return loadScheduleForActor(runtime.service, runtime.pool, id, access, need);
  }

  function guard<A>(fn: (args: A) => Promise<ToolText>): (args: A) => Promise<ToolText> {
    return async (args) => {
      try {
        return await fn(args);
      } catch (err) {
        return errText(err);
      }
    };
  }

  return {
    create: guard(
      async (args: {
        title: string;
        prompt: string;
        recurrence: unknown;
        timezone?: string;
        maxRuns?: number;
        provider?: ScheduleProvider;
        model?: string;
        reasoningEffort?: "low" | "medium" | "high" | "xhigh";
      }) => {
        const { teamId, projectId, access } = await actor();
        if (projectId) await assertCanScheduleInProject(runtime.pool, projectId, access);
        const created = await runtime.service.create({
          teamId,
          projectId,
          createdBy: access.userId,
          title: args.title,
          prompt: args.prompt,
          provider: args.provider,
          recurrence: args.recurrence,
          timezone: args.timezone,
          maxRuns: args.maxRuns,
          model: args.model ?? null,
          reasoningEffort: args.reasoningEffort ?? null,
        });
        const next = created.next_run_at ? created.next_run_at.toISOString() : "no upcoming run";
        return text(
          `Created schedule "${created.title}" (${created.id}). Model: ${created.model} (${created.reasoning_effort}). Next run: ${next}.`,
        );
      },
    ),
    list: guard(async (args: { status?: "active" | "paused" | "completed" | "archived" }) => {
      const { teamId, access } = await actor();
      const rows = await filterViewableSchedules(
        runtime.pool,
        await runtime.service.list({ teamId, status: args.status }),
        access,
      );
      return rows.length === 0 ? text("No schedules yet.") : text(rows.map(describeSchedule).join("\n"));
    }),
    update: guard(
      async (args: {
        id: string;
        title?: string;
        prompt?: string;
        recurrence?: unknown;
        timezone?: string;
        maxRuns?: number;
        provider?: ScheduleProvider;
        model?: string;
        reasoningEffort?: "low" | "medium" | "high" | "xhigh";
      }) => {
        const { access } = await actor();
        await loadScheduleForActor(runtime.service, runtime.pool, args.id, access, "manage");
        const updated = await runtime.service.update(
          args.id,
          {
            title: args.title,
            prompt: args.prompt,
            provider: args.provider,
            model: args.model,
            reasoningEffort: args.reasoningEffort,
            recurrence: args.recurrence,
            timezone: args.timezone,
            maxRuns: args.maxRuns,
          },
          access.userId,
        );
        return text(updated ? `Updated schedule ${updated.id}.` : `schedule ${args.id} not found`);
      },
    ),
    pause: guard(async (args: { id: string }) => {
      await scheduleFor(args.id, "stop");
      const paused = await runtime.service.pause(args.id);
      return text(paused ? `Paused schedule ${args.id}.` : `schedule ${args.id} was not active`);
    }),
    delete: guard(async (args: { id: string }) => {
      await scheduleFor(args.id, "stop");
      await runtime.service.remove(args.id);
      return text(`Deleted schedule ${args.id}.`);
    }),
    getRuns: guard(async (args: { id: string; limit?: number }) => {
      await scheduleFor(args.id, "view");
      const runs = await runtime.service.listExecutions(args.id, { limit: scheduleRunsLimit(args.limit) });
      if (runs.length === 0) return text("No runs yet for this schedule.");
      const lines = runs.map(
        (r) =>
          `• ${r.scheduled_for.toISOString()} — ${r.status} · ${r.model} (${r.reasoning_effort}) · $${r.cost_usd.toFixed(4)} · ${r.input_tokens}in/${r.output_tokens}out${r.error ? ` · error: ${r.error}` : ""}`,
      );
      return text(lines.join("\n"));
    }),
  };
}

export function createScheduleMcpServer(runtime: ScheduleToolRuntime, session: AgentSession, _signal: AbortSignal) {
  const h = createScheduleHandlers(runtime, session);
  return createSdkMcpServer({
    name: SOMIC_SCHEDULE_MCP_SERVER,
    version: "1.0.0",
    alwaysLoad: true,
    tools: [
      tool(
        SCHEDULE_TOOL_NAMES.create,
        SCHEDULE_TOOL_DESCRIPTIONS.create,
        {
          title: z.string().min(1).max(120),
          prompt: z.string().min(1).max(10_000).describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.prompt),
          recurrence: recurrenceSchema,
          timezone: z.string().optional().describe("IANA timezone, default UTC"),
          maxRuns: z.number().int().positive().optional().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.maxRuns),
          provider: z.enum(SCHEDULE_PROVIDERS_ENUM).optional(),
          model: z.string().optional().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.model),
          reasoningEffort: z.enum(["low", "medium", "high", "xhigh"]).optional().describe("default high"),
        },
        (args) => h.create(args),
        { alwaysLoad: true },
      ),
      tool(
        SCHEDULE_TOOL_NAMES.list,
        SCHEDULE_TOOL_DESCRIPTIONS.list,
        { status: z.enum(["active", "paused", "completed", "archived"]).optional() },
        (args) => h.list(args),
        { alwaysLoad: true },
      ),
      tool(
        SCHEDULE_TOOL_NAMES.update,
        SCHEDULE_TOOL_DESCRIPTIONS.update,
        {
          id: z.string().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.id),
          title: z.string().min(1).max(120).optional(),
          prompt: z.string().min(1).max(10_000).optional().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.newPrompt),
          recurrence: recurrenceSchema.optional(),
          timezone: z.string().optional(),
          maxRuns: z.number().int().positive().optional(),
          provider: z.enum(SCHEDULE_PROVIDERS_ENUM).optional(),
          model: z.string().optional(),
          reasoningEffort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
        },
        (args) => h.update(args),
        { alwaysLoad: true },
      ),
      tool(
        SCHEDULE_TOOL_NAMES.pause,
        SCHEDULE_TOOL_DESCRIPTIONS.pause,
        { id: z.string().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.id) },
        (args) => h.pause(args),
        {
          alwaysLoad: true,
        },
      ),
      tool(
        SCHEDULE_TOOL_NAMES.delete,
        SCHEDULE_TOOL_DESCRIPTIONS.delete,
        { id: z.string().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.id) },
        (args) => h.delete(args),
        { alwaysLoad: true },
      ),
      tool(
        SCHEDULE_TOOL_NAMES.getRuns,
        SCHEDULE_TOOL_DESCRIPTIONS.getRuns,
        {
          id: z.string().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.id),
          limit: z.number().int().optional().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.limit),
        },
        (args) => h.getRuns(args),
        { alwaysLoad: true },
      ),
    ].map(guideSdkTool),
  });
}

function scheduleRunsLimit(limit: number | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return SCHEDULE_RUNS_DEFAULT;
  return Math.min(SCHEDULE_RUNS_MAX, Math.max(1, Math.trunc(limit)));
}
