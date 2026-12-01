import { join } from "node:path";
import { createAppsMcpServer, SOMIC_APPS_MCP_SERVER, SOMIC_APPS_TOOL_NAMES } from "@/agent/capabilities/apps-tool.ts";
import {
  type BrowserTabsToolRuntime,
  createBrowserTabsMcpServer,
  SOMIC_BROWSER_TABS_MCP_SERVER,
  SOMIC_BROWSER_TABS_TOOL_NAMES,
} from "@/agent/capabilities/browser-tabs-tool.ts";
import {
  createProjectChatsMcpServer,
  type ProjectChatsToolRuntime,
  SOMIC_PROJECT_CHATS_MCP_SERVER,
  SOMIC_PROJECT_CHATS_TOOL_NAMES,
} from "@/agent/capabilities/project-chats-tool.ts";
import {
  createAgentQuestionMcpServer,
  SOMIC_QUESTION_MCP_SERVER,
  SOMIC_QUESTION_TOOL,
  SOMIC_SUGGEST_CUSTOM_APP_TOOL,
} from "@/agent/capabilities/question-tool.ts";
import { createRunAgentMcpServer } from "@/agent/capabilities/run-agent-tool.ts";
import type { AgentRuntimeCapabilityConfig } from "@/agent/capabilities/runtime-config.ts";
import {
  createScheduleMcpServer,
  type ScheduleToolRuntime,
  SOMIC_SCHEDULE_MCP_SERVER,
  SOMIC_SCHEDULE_TOOL_NAMES,
} from "@/agent/capabilities/schedule-tool.ts";
import {
  createSkillMcpServer,
  type SkillToolRuntime,
  SOMIC_SKILL_MCP_SERVER,
  SOMIC_SKILL_TOOL_NAMES,
} from "@/agent/capabilities/skill-tool.ts";
import {
  createTrendsSubmitMcpServer,
  SOMIC_TRENDS_MCP_SERVER,
  SOMIC_TRENDS_TOOL_NAMES,
  type TrendsSubmitToolRuntime,
} from "@/agent/capabilities/trends-submit-tool.ts";
import { formatAppsOffNote, formatConnectedAppsPrompt } from "@/agent/installed-agent-tools-prompt.ts";
import { CAPABILITY_ROWS } from "@/agent/model-capabilities/catalog.ts";
import {
  type AgentRouteAuthority,
  type RequestedAgentRouteResolution,
  readAgentRouteAuthority,
  resolveRequestedAgentRoute,
} from "@/agent/model-capabilities/requested-agent-route.ts";
import { buildProjectChatsPointer } from "@/agent/project-chat-context.ts";
import type { AgentQuestionRuntime } from "@/agent/questions.ts";
import {
  RUN_AGENT_MCP_SERVER,
  RUN_AGENT_TOOL,
  type RunAgentRequest,
  runAgentPermittedModelsNote,
} from "@/agent/run-agent/contract.ts";
import {
  type RunAgentCaller,
  type RunAgentTurnRegistry,
  runAgentTurnTokenKeyFromEnv,
  signRunAgentTurnToken,
} from "@/agent/run-agent/cross-worker.ts";
import {
  createRunAgentTurnUsage,
  guestCappedProviderRefusal,
  type RunAgentTurnHostInput,
  runAgentChildAdmission,
} from "@/agent/run-agent/turn-host.ts";
import type { AgentSession } from "@/agent/session.ts";
import { chatMemberTag } from "@/agent/user-profile-context.ts";
import {
  type AppsOffReason,
  accountLabelForAgent,
  listStoppedAppConnections,
  resolveAppsTurnState,
} from "@/apps/app-chat-access.ts";
import { formatStoppedAppsNote } from "@/apps/app-next-step.ts";
import type { AppsRuntime } from "@/apps/apps-service.ts";
import { TRIAL_STEP_RESERVE_CENTS } from "@/billing/agent-trial-spend.ts";
import type { PgPool } from "@/db/pool.ts";
import { assertCursorTurnAllowed } from "@/monitoring/cursor/cap.ts";
import { isCursorExecutionSuppressed } from "@/monitoring/cursor/health.ts";
import { countProjectChats, resolveProjectChatsContext } from "@/projects/project-chats.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { SCHEDULED_FIRE_APPS_OFF_NOTE } from "@/scheduling/scheduled-fire-apps.ts";
import { ValidationError, WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { isLegacyDomainFollowUpTurn } from "./legacy-follow-up-drain.ts";

const log = createLogger("agent-runtime-tool-config");

function runtimeToolEnv(session: AgentSession): Record<string, string> {
  const env: Record<string, string> = {
    SOMIC_TASK_ID: session.task_id,
    SOMIC_SESSION_ID: session.id,
  };
  if (process.env.DATABASE_URL) env.DATABASE_URL = process.env.DATABASE_URL;
  if (process.env.REDIS_URL) env.REDIS_URL = process.env.REDIS_URL;
  return env;
}

/**
 * Inject the ask-user tool for every provider. The in-process server is what
 * the host-SDK Claude lane runs; a sandboxed turn of any provider reaches the
 * same tool through the host studio-tools broker (see `inSandboxMcpDelivery`),
 * and host-local Codex/OpenCode lanes skip an in-process entry they cannot run.
 */
export function runtimeConfigWithQuestionTool(
  config: AgentRuntimeCapabilityConfig,
  runtime: AgentQuestionRuntime,
  session: AgentSession,
  signal: AbortSignal,
): AgentRuntimeCapabilityConfig {
  const allowedTools = new Set(config.allowedTools);
  allowedTools.add(SOMIC_QUESTION_TOOL);
  allowedTools.add(SOMIC_SUGGEST_CUSTOM_APP_TOOL);
  return {
    ...config,
    allowedTools: [...allowedTools],
    mcpServers: {
      ...(config.mcpServers ?? {}),
      [SOMIC_QUESTION_MCP_SERVER]: createAgentQuestionMcpServer(runtime, session, signal),
    },
  };
}

/** Inject the schedule tool: inline for Claude, stdio MCP for Codex. It acts as the turn's author. */
export function runtimeConfigWithScheduleTool(
  config: AgentRuntimeCapabilityConfig,
  runtime: ScheduleToolRuntime,
  session: AgentSession,
  signal: AbortSignal,
): AgentRuntimeCapabilityConfig {
  const allowedTools = new Set(config.allowedTools);
  for (const name of SOMIC_SCHEDULE_TOOL_NAMES) allowedTools.add(name);
  if (config.provider !== "claude") {
    return {
      ...config,
      allowedTools: [...allowedTools],
      mcpServers: {
        ...(config.mcpServers ?? {}),
        [SOMIC_SCHEDULE_MCP_SERVER]: {
          type: "stdio",
          command: "bun",
          args: ["run", join(process.cwd(), "src/tools/mcp-schedule.ts")],
          env: { ...runtimeToolEnv(session), SOMIC_MESSAGE_ID: runtime.currentMessageId },
          alwaysLoad: true,
        },
      },
    };
  }
  return {
    ...config,
    allowedTools: [...allowedTools],
    mcpServers: {
      ...(config.mcpServers ?? {}),
      [SOMIC_SCHEDULE_MCP_SERVER]: createScheduleMcpServer(runtime, session, signal),
    },
  };
}

/** Inject the skill creation tool: inline for Claude, stdio MCP for Codex. */
export function runtimeConfigWithSkillTool(
  config: AgentRuntimeCapabilityConfig,
  runtime: SkillToolRuntime,
  session: AgentSession,
  signal: AbortSignal,
): AgentRuntimeCapabilityConfig {
  const allowedTools = new Set(config.allowedTools);
  for (const name of SOMIC_SKILL_TOOL_NAMES) allowedTools.add(name);
  if (config.provider !== "claude") {
    return {
      ...config,
      allowedTools: [...allowedTools],
      mcpServers: {
        ...(config.mcpServers ?? {}),
        [SOMIC_SKILL_MCP_SERVER]: {
          type: "stdio",
          command: "bun",
          args: ["run", join(process.cwd(), "src/tools/mcp-skills.ts")],
          env: {
            ...runtimeToolEnv(session),
            SOMIC_MESSAGE_ID: runtime.currentMessageId,
          },
          alwaysLoad: true,
        },
      },
    };
  }
  return {
    ...config,
    allowedTools: [...allowedTools],
    mcpServers: {
      ...(config.mcpServers ?? {}),
      [SOMIC_SKILL_MCP_SERVER]: createSkillMcpServer(runtime, session, signal),
    },
  };
}

/**
 * Mount the project chats tools when this turn has a person behind it, and
 * return the one-line pointer that tells the agent they exist. A turn without a
 * signed-in author (scheduled fire, detached author, child run) gets neither:
 * there is no one whose access the tools could use. Inline for Claude, stdio
 * MCP for host Codex/OpenCode, the host broker for sandboxed agents. Fails
 * open: a lookup error leaves the turn without the tools, never failed.
 */
export async function runtimeConfigWithProjectChatsTool(
  config: AgentRuntimeCapabilityConfig,
  runtime: Omit<ProjectChatsToolRuntime, "currentMessageId"> | undefined,
  session: AgentSession,
  currentMessageId: string,
  signal: AbortSignal,
): Promise<{ config: AgentRuntimeCapabilityConfig; pointer: string }> {
  if (!runtime) return { config, pointer: "" };
  let pointer: string;
  try {
    const context = await resolveProjectChatsContext(runtime.pool, {
      taskId: session.task_id,
      messageId: currentMessageId,
    });
    if (!context) return { config, pointer: "" };
    pointer = buildProjectChatsPointer(await countProjectChats(runtime.pool, context));
  } catch (error) {
    log.warn("project chats tools unavailable for this turn", {
      task_id: session.task_id,
      error: error instanceof Error ? error.name : typeof error,
    });
    return { config, pointer: "" };
  }
  const allowedTools = new Set(config.allowedTools);
  for (const name of SOMIC_PROJECT_CHATS_TOOL_NAMES) allowedTools.add(name);
  const server =
    config.provider === "claude"
      ? createProjectChatsMcpServer({ ...runtime, currentMessageId }, session, signal)
      : {
          type: "stdio" as const,
          command: "bun",
          args: ["run", join(process.cwd(), "src/tools/mcp-project-chats.ts")],
          env: { ...runtimeToolEnv(session), SOMIC_MESSAGE_ID: currentMessageId },
          alwaysLoad: true,
        };
  return {
    config: {
      ...config,
      allowedTools: [...allowedTools],
      mcpServers: { ...(config.mcpServers ?? {}), [SOMIC_PROJECT_CHATS_MCP_SERVER]: server },
    },
    pointer,
  };
}

/**
 * The agent's note when a scheduled fire cannot use the creator's apps.
 */
function appsOffNote(off: { reason: AppsOffReason; apps: readonly { name: string }[] }): string {
  return formatAppsOffNote(off.apps, SCHEDULED_FIRE_APPS_OFF_NOTE);
}

/**
 * The author's paused or expired apps and the step that brings each back. Advisory: a failed
 * lookup leaves the line out and never costs the turn the apps it can use.
 */
async function stoppedAppsNote(runtime: AppsRuntime, authorId: string): Promise<string> {
  try {
    return formatStoppedAppsNote(await listStoppedAppConnections(runtime.pool, authorId), runtime.appsPageUrl);
  } catch (error) {
    log.warn("stopped apps note unavailable for this turn", {
      error: error instanceof Error ? error.name : typeof error,
    });
    return "";
  }
}

/**
 * Whether the `apps` server can reach this provider on this runtime, so the
 * prompt never names tools the agent lacks. Sandboxed turns (Vercel, a
 * DigitalOcean droplet) of every provider get it as the studio-tools broker
 * entry (`sandbox-mcp.ts`; Cursor through its remote-server lane, Codex and
 * OpenCode as remote MCP). On the host only Claude runs the in-process server:
 * host Codex/OpenCode cannot, and host Cursor gets no Studio MCP at all.
 */
export function appsServerReachesRoute(provider: AgentProviderId, backend: RuntimeBackendKind): boolean {
  switch (backend) {
    case "vercel":
    case "digitalocean":
    case RUNTIME_PROVIDER_CLOUD_RUNNER:
      return provider === "claude" || provider === "codex" || provider === "cursor" || provider === "opencode";
    case "host":
      return provider === "claude";
  }
}

/**
 * Mount the `apps` server when this turn may use its author's connected apps
 * (`resolveAppsTurnState`: a person's own message or eligible schedule, with
 * at least one active app), and
 * return the per-turn block naming those apps. When the author's apps are off
 * this turn, return one line naming them and how they come back instead. The
 * author's paused or expired apps get one more line naming the step that
 * brings each back, whether or not anything is mounted. The
 * same in-process server is what the host Claude lane runs; a sandboxed turn
 * gets it through the studio-tools broker (`appsServerReachesRoute`). Fails
 * open: a lookup error leaves the turn without apps, never failed.
 */
export async function runtimeConfigWithAppsTool(
  config: AgentRuntimeCapabilityConfig,
  runtime: AppsRuntime | undefined,
  session: AgentSession,
  turn: {
    payload: { messageId: string; serverPrompt?: string; serverFollowUp?: unknown };
    runtimeBackendKind: RuntimeBackendKind;
  },
): Promise<{ config: AgentRuntimeCapabilityConfig; pointer: string }> {
  if (!runtime) return { config, pointer: "" };
  const messageId = turn.payload.messageId;
  if (!appsServerReachesRoute(config.provider, turn.runtimeBackendKind)) return { config, pointer: "" };
  let pointer: string;
  try {
    const { access, off, authorId } = await resolveAppsTurnState(runtime.pool, {
      sessionId: session.id,
      messageId,
      serverOriginated: isLegacyDomainFollowUpTurn(turn.payload),
    });
    const stopped = authorId ? await stoppedAppsNote(runtime, authorId) : "";
    if (!access) return { config, pointer: [off ? appsOffNote(off) : "", stopped].filter(Boolean).join("\n") };
    pointer = [
      formatConnectedAppsPrompt(
        access.connections.map((app) => ({ ...app, accountLabel: accountLabelForAgent(access, app.accountLabel) })),
        chatMemberTag(session.id, access.authorId),
      ),
      stopped,
    ]
      .filter(Boolean)
      .join("\n");
  } catch (error) {
    log.warn("apps tools unavailable for this turn", {
      task_id: session.task_id,
      error: error instanceof Error ? error.name : typeof error,
    });
    return { config, pointer: "" };
  }
  const allowedTools = new Set(config.allowedTools);
  for (const name of SOMIC_APPS_TOOL_NAMES) allowedTools.add(name);
  return {
    config: {
      ...config,
      allowedTools: [...allowedTools],
      mcpServers: {
        ...(config.mcpServers ?? {}),
        [SOMIC_APPS_MCP_SERVER]: createAppsMcpServer(runtime, { currentMessageId: messageId }, session),
      },
    },
    pointer,
  };
}

/**
 * Mount the Trends submission tool when this turn has a person behind it: it
 * makes their page public, so a scheduled or detached turn never sees it. The
 * in-process server is what host-SDK Claude runs; a sandboxed turn of any
 * provider reaches the same tool through the host studio-tools broker. Host
 * Codex/OpenCode skip the in-process entry: there is no stdio wrapper, because
 * the submission needs this worker's file access handler. Fails open: a lookup
 * error leaves the turn without the tool, never failed.
 */
export async function runtimeConfigWithTrendsSubmitTool(
  config: AgentRuntimeCapabilityConfig,
  runtime: Omit<TrendsSubmitToolRuntime, "currentMessageId"> | undefined,
  session: AgentSession,
  currentMessageId: string,
  signal: AbortSignal,
): Promise<AgentRuntimeCapabilityConfig> {
  if (!runtime) return config;
  try {
    const context = await resolveProjectChatsContext(runtime.pool, {
      taskId: session.task_id,
      messageId: currentMessageId,
    });
    if (!context) return config;
  } catch (error) {
    log.warn("trends submit tool unavailable for this turn", {
      task_id: session.task_id,
      error: error instanceof Error ? error.name : typeof error,
    });
    return config;
  }
  const allowedTools = new Set(config.allowedTools);
  for (const name of SOMIC_TRENDS_TOOL_NAMES) allowedTools.add(name);
  return {
    ...config,
    allowedTools: [...allowedTools],
    mcpServers: {
      ...(config.mcpServers ?? {}),
      [SOMIC_TRENDS_MCP_SERVER]: createTrendsSubmitMcpServer({ ...runtime, currentMessageId }, session, signal),
    },
  };
}

/**
 * Mount the `browser_tabs` server when the turn's chat belongs to a project:
 * the agent drives the browser of the person who sent the turn (resolved per
 * call; a turn without one gets a clear "no personal browser" result). The
 * in-process server is what host-SDK Claude runs; a sandboxed turn of any
 * provider reaches the same tools through the host studio-tools broker. Fails
 * open: a lookup error leaves the turn without the tools, never failed.
 */
export async function runtimeConfigWithBrowserTabsTool(
  config: AgentRuntimeCapabilityConfig,
  runtime: BrowserTabsToolRuntime | undefined,
  session: AgentSession,
  currentMessageId: string,
): Promise<AgentRuntimeCapabilityConfig> {
  if (!runtime) return config;
  try {
    const task = await runtime.pool.query<{ project_id: string | null }>(
      "SELECT project_id::text FROM tasks WHERE id = $1",
      [session.task_id],
    );
    if (!task.rows[0]?.project_id) return config;
  } catch (error) {
    log.warn("browser tabs tools unavailable for this turn", {
      task_id: session.task_id,
      error: error instanceof Error ? error.name : typeof error,
    });
    return config;
  }
  const allowedTools = new Set(config.allowedTools);
  for (const name of SOMIC_BROWSER_TABS_TOOL_NAMES) allowedTools.add(name);
  return {
    ...config,
    allowedTools: [...allowedTools],
    mcpServers: {
      ...(config.mcpServers ?? {}),
      [SOMIC_BROWSER_TABS_MCP_SERVER]: createBrowserTabsMcpServer(runtime, { currentMessageId }, session),
    },
  };
}

/** The worker's tool runtimes; the skills tool falls back to `pool` when it has no runtime of its own. */
export interface TurnToolRuntimes {
  pool?: PgPool;
  questionRuntime?: AgentQuestionRuntime;
  scheduleRuntime?: Omit<ScheduleToolRuntime, "currentMessageId">;
  skillRuntime?: Omit<SkillToolRuntime, "currentMessageId">;
  projectChatsRuntime?: Omit<ProjectChatsToolRuntime, "currentMessageId">;
  trendsSubmitRuntime?: Omit<TrendsSubmitToolRuntime, "currentMessageId">;
  /** Reaches the worker that owns a live turn; with the registry, mounts `run_agent`. */
  runAgentCaller?: RunAgentCaller;
  /** This worker's live turns that serve `run_agent`. */
  runAgentRegistry?: RunAgentTurnRegistry;
  /** The person's in-app browser tabs (`createBrowserTabsToolRuntime`); absent → no browser tools. */
  browserTabs?: BrowserTabsToolRuntime;
}

/** One predicate for mounting `run_agent` and hosting it, so a mounted tool always has a host. */
function runAgentAvailable(runtimes: TurnToolRuntimes, session: AgentSession): boolean {
  return (
    Boolean(runtimes.runAgentCaller && runtimes.runAgentRegistry && runtimes.pool) &&
    session.purpose !== "human_briefing"
  );
}

/**
 * Mount `run_agent` (the `agents` server): inline for host Claude, stdio for
 * host Codex/OpenCode, and the studio-tools broker for every sandboxed
 * provider (`inSandboxMcpDelivery` rewrites the entry by name). Host Cursor
 * receives no Studio MCP (`resolveCursorStudioMcpDelivery`). Sub-agents never
 * get it: a child run carries no MCP servers at all.
 */
export function runtimeConfigWithRunAgentTool(
  config: AgentRuntimeCapabilityConfig,
  runtimes: TurnToolRuntimes,
  session: AgentSession,
  currentMessageId: string,
  signal: AbortSignal,
): AgentRuntimeCapabilityConfig {
  const caller = runtimes.runAgentCaller;
  if (!caller || !runAgentAvailable(runtimes, session)) return config;
  const turnTokenKey = config.provider === "claude" ? null : runAgentTurnTokenKeyFromEnv();
  // A stdio process can only relay; unsigned relays are always refused, so never offer a dead tool.
  if (config.provider !== "claude" && !turnTokenKey) return config;
  const server =
    config.provider === "claude"
      ? createRunAgentMcpServer(caller, { sessionId: session.id, turnMessageId: currentMessageId }, signal)
      : {
          type: "stdio" as const,
          command: "bun",
          args: ["run", join(process.cwd(), "src/tools/mcp-agents.ts")],
          // Only the turn identity and the bridge: this process never touches the database.
          env: {
            SOMIC_SESSION_ID: session.id,
            SOMIC_MESSAGE_ID: currentMessageId,
            // This turn's relay token only: it cannot start children for any other turn.
            ...(turnTokenKey
              ? {
                  SOMIC_RUN_AGENT_TURN_TOKEN: signRunAgentTurnToken(turnTokenKey, {
                    sessionId: session.id,
                    turnMessageId: currentMessageId,
                  }),
                }
              : {}),
            ...(process.env.REDIS_URL ? { REDIS_URL: process.env.REDIS_URL } : {}),
          },
          alwaysLoad: true,
        };
  return {
    ...config,
    allowedTools: [...new Set([...config.allowedTools, RUN_AGENT_TOOL])],
    mcpServers: { ...(config.mcpServers ?? {}), [RUN_AGENT_MCP_SERVER]: server },
  };
}

/**
 * Why a Cursor sub-agent may not start, or null. The same gate a chat turn on
 * Cursor meets at admission (`assertCursorTurnAllowed`: the provider is enabled
 * and the monthly allowance is not spent), plus the operational cooldown the
 * Cursor-first router honors — a named Cursor child must not slip past either.
 */
async function cursorSubAgentRefusal(pool: PgPool): Promise<string | null> {
  try {
    await assertCursorTurnAllowed(pool);
  } catch (error) {
    if (error instanceof ValidationError) return "Cursor is not enabled on this server. Pick another agent.";
    if (error instanceof WorkerError && error.statusCode < 500) return error.message;
    throw error;
  }
  if (await isCursorExecutionSuppressed(pool)) {
    return "Cursor is cooling down after recent failures. Pick another agent or try again later.";
  }
  return null;
}

/** The worker's `run_agent` host: what the loop serves calls with, plus the turn's note naming what it admits. */
export interface RunAgentWorkerHost extends RunAgentTurnHostInput {
  /**
   * The turn note naming every model a start may name, or "" when the turn's
   * provider does not receive `run_agent` (`config` lacks it, or host Cursor,
   * which gets no Studio MCP). Built by the same judgment each call meets
   * (`judge` below) plus the guest spend cap, so the note names exactly what a
   * start is admitted with. Fails open to "" on any failed read.
   */
  modelsNote(config: AgentRuntimeCapabilityConfig, backend: RuntimeBackendKind): Promise<string>;
}

/**
 * The turn loop's `run_agent` host, or undefined when the tool is not mounted.
 * Create it once per turn: its call counts must survive a sandbox-recovery
 * re-entry. Every call is judged against the turn's author (`actorUserId`):
 * the team allowlist narrowed by their own list, their model switches, and the
 * Cursor admission gate for a Cursor child.
 */
export function runAgentTurnHost(
  runtimes: TurnToolRuntimes,
  session: AgentSession,
  turn: {
    teamId: string | null;
    actorUserId: string | null;
    /** `sharedTreeSubAgentRefusal` for this turn's runtime and workspace, or null. */
    sharedTreeRefusal: string | null;
    /**
     * The payer's live balance for the children, read as each one starts.
     * Every child is Studio-funded, whatever funds the root: `readBalance`
     * returns the payer's uncached Studio quota and what this turn's children
     * may really still spend of it. `balanceExhausted` aborts once that runs
     * out mid-turn.
     */
    childSpend?: {
      readBalance(): Promise<{
        quota: { allowed: boolean; blockReason?: string } | null;
        remainingUsd: number | undefined;
      }>;
      balanceExhausted?: AbortSignal;
    };
  },
): RunAgentWorkerHost | undefined {
  const { runAgentRegistry: registry, pool } = runtimes;
  if (!registry || !pool || !runAgentAvailable(runtimes, session)) return undefined;
  // A guest (the sender is not in the project's team) gets a lower per-child ceiling.
  let guest: Promise<boolean> | undefined;
  const isGuest = (): Promise<boolean> => {
    guest ??=
      turn.actorUserId && turn.teamId
        ? pool
            .query<{ member: boolean }>(
              "SELECT EXISTS (SELECT 1 FROM memberships WHERE user_id = $1::uuid AND team_id = $2::uuid) AS member",
              [turn.actorUserId, turn.teamId],
            )
            .then((result) => result.rows[0]?.member !== true)
        : Promise.resolve(false);
    // A failed lookup is not remembered: the next call asks again.
    const pending = guest;
    pending.catch(() => {
      if (guest === pending) guest = undefined;
    });
    return pending;
  };
  const childSpend = turn.childSpend;
  let trialChildReservations = 0;
  // One judgment for a call and for the turn's list: the shared folder, the author's authority, the Cursor gate.
  const judge = async (
    request: RunAgentRequest,
    readAuthority: () => Promise<AgentRouteAuthority>,
    cursorRefusal: () => Promise<string | null>,
  ): Promise<RequestedAgentRouteResolution> => {
    if (!request.isolated && turn.sharedTreeRefusal) return { ok: false, reason: turn.sharedTreeRefusal };
    const authority = await readAuthority();
    const resolved = resolveRequestedAgentRoute({ request, currentProvider: session.provider, authority });
    if (!resolved.ok || resolved.route.provider !== "cursor") return resolved;
    const refusal = await cursorRefusal();
    return refusal ? { ok: false, reason: refusal } : resolved;
  };
  return {
    registry,
    usage: createRunAgentTurnUsage(),
    ...(childSpend
      ? {
          async admitChild() {
            const reservation = ++trialChildReservations;
            const [balance, guestSender] = await Promise.all([
              childSpend.readBalance(),
              isGuest().catch((error: unknown) => {
                log.warn("run_agent guest check failed", {
                  session_id: session.id,
                  error: error instanceof Error ? error.message : String(error),
                });
                return null;
              }),
            ]);
            if (guestSender === null) {
              return {
                ok: false as const,
                reason: "The sub-agent could not start: this chat's team membership could not be checked. Try again.",
              };
            }
            const trial = (balance.quota as { trial?: { ceilingCents?: number } } | null)?.trial;
            const unitUsd =
              trial?.ceilingCents && trial.ceilingCents > 0 && typeof balance.remainingUsd === "number"
                ? (balance.remainingUsd / trial.ceilingCents) * (TRIAL_STEP_RESERVE_CENTS / 100)
                : 0;
            const remainingUsd =
              typeof balance.remainingUsd === "number"
                ? Math.max(0, balance.remainingUsd - Math.max(0, reservation - 1) * unitUsd)
                : balance.remainingUsd;
            const admission = runAgentChildAdmission({
              ...balance,
              remainingUsd,
              guest: guestSender,
            });
            return admission;
          },
          releaseChild() {
            if (trialChildReservations > 0) trialChildReservations -= 1;
          },
          ...(childSpend.balanceExhausted ? { balanceExhausted: childSpend.balanceExhausted } : {}),
        }
      : {}),
    async resolveRoute(request) {
      const actorUserId = turn.actorUserId;
      if (!actorUserId) return { ok: false, reason: "run_agent needs a person behind this turn." };
      const readAuthority = () => readRunAgentAuthority(pool, { teamId: turn.teamId, actorUserId });
      return judge(request, readAuthority, () => cursorSubAgentRefusal(pool));
    },
    async modelsNote(config, backend) {
      if (!turn.actorUserId || !config.mcpServers?.[RUN_AGENT_MCP_SERVER]) return "";
      // Host Cursor receives no Studio MCP at all (`resolveCursorStudioMcpDelivery`), so no run_agent.
      if (config.provider === "cursor" && backend === "host") return "";
      try {
        const authority = await readRunAgentAuthority(pool, { teamId: turn.teamId, actorUserId: turn.actorUserId });
        const readAuthority = async () => authority;
        // One Cursor gate read for the whole list; a gate that cannot answer closes Cursor, never the note.
        let cursorGate: Promise<string | null> | undefined;
        const cursorRefusal = () => (cursorGate ??= cursorSubAgentRefusal(pool).catch(() => "unavailable"));
        // A guest's child is held to the guest cap, which refuses a provider that reports spend only at exit.
        // An unknown membership leaves the note out: every start would be refused until it reads.
        const guestCapped = childSpend ? await isGuest() : false;
        const models: string[] = [];
        for (const row of CAPABILITY_ROWS) {
          if (!row.selectable) continue;
          const resolved = await judge({ prompt: "", model: row.id, isolated: true }, readAuthority, cursorRefusal);
          if (!resolved.ok || (guestCapped && guestCappedProviderRefusal(resolved.route.provider))) continue;
          models.push(row.id);
        }
        return runAgentPermittedModelsNote(models, { isolatedOnly: turn.sharedTreeRefusal !== null });
      } catch (error) {
        log.warn("run_agent models note skipped", {
          session_id: session.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return "";
      }
    },
  };
}

/** What the turn's author may run, read the same way for each `run_agent` call and for the turn's models note. */
function readRunAgentAuthority(pool: PgPool, turn: { teamId: string | null; actorUserId: string }) {
  return readAgentRouteAuthority(pool, { teamId: turn.teamId, actorUserId: turn.actorUserId, withToggles: true });
}

/**
 * Every first-party Studio tool a turn gets, in one composition: ask the user,
 * schedule, skills, project chats, Trends, browser tabs, sub-agents. Each is absent when its runtime is.
 * Returns the project chats pointer for the prompt alongside the config.
 */
export async function buildTurnToolConfig(
  config: AgentRuntimeCapabilityConfig,
  runtimes: TurnToolRuntimes,
  session: AgentSession,
  currentMessageId: string,
  signal: AbortSignal,
): Promise<{ config: AgentRuntimeCapabilityConfig; pointer: string }> {
  let turnConfig = runtimes.questionRuntime
    ? runtimeConfigWithQuestionTool(config, runtimes.questionRuntime, session, signal)
    : config;
  if (runtimes.scheduleRuntime) {
    turnConfig = runtimeConfigWithScheduleTool(
      turnConfig,
      { ...runtimes.scheduleRuntime, currentMessageId },
      session,
      signal,
    );
  }
  const skillRuntime = runtimes.skillRuntime ?? (runtimes.pool ? { pool: runtimes.pool } : undefined);
  if (skillRuntime) {
    turnConfig = runtimeConfigWithSkillTool(turnConfig, { ...skillRuntime, currentMessageId }, session, signal);
  }
  const projectChats = await runtimeConfigWithProjectChatsTool(
    turnConfig,
    runtimes.projectChatsRuntime,
    session,
    currentMessageId,
    signal,
  );
  const withTrends = await runtimeConfigWithTrendsSubmitTool(
    projectChats.config,
    runtimes.trendsSubmitRuntime,
    session,
    currentMessageId,
    signal,
  );
  return {
    config: runtimeConfigWithRunAgentTool(
      await runtimeConfigWithBrowserTabsTool(withTrends, runtimes.browserTabs, session, currentMessageId),
      runtimes,
      session,
      currentMessageId,
      signal,
    ),
    pointer: projectChats.pointer,
  };
}
