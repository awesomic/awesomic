import { afterEach } from "bun:test";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { QueryFn } from "../../agent/loop.ts";
import {
  SOMIC_CURSOR_FAKE_BROKER_ENV,
  SOMIC_CURSOR_FAKE_BROKER_MODE_ENV,
} from "../../agent/provider-auth/cursor-fake-broker.ts";
import { PROVIDER_AUTH_STAGING_FAKE_PROVIDER_ENABLED_ENV } from "../../agent/provider-auth/staging-fake-provider.ts";
import { RUNTIME_CAPABILITY_PROMPT_DIGEST_OPTION } from "../../agent/runtime-capabilities.ts";
import type { AgentSession, AgentSessionStore } from "../../agent/session.ts";
import type { ProviderAuthSelectionRow } from "../../integrations/provider-subscription-store.ts";
import type { CostAggregator } from "../../monitoring/cost-aggregator.ts";
import { EXPECTED_FILESYSTEM_CONFINEMENT_READINESS } from "../../runtime/filesystem-confinement-readiness.ts";
import type {
  IssuedRuntimeToken,
  IssueRuntimeTokenInput,
  RuntimeTokenStore,
  VerifyRuntimeTokenInput,
  VerifyRuntimeTokenResult,
} from "../../runtime/runtime-token-store.ts";
import type { RunnerRpcTransport } from "../../sandbox/digitalocean/runner-rpc.ts";
import type { AgentEventEnvelope, AgentSessionStatus } from "../../shared/types/events.ts";
import type { AgentWorkerDeps } from "../agent-worker.ts";
import { agentWorkerArtifactsRoot, MESSAGE_ID, SESSION_ID, TASK_ID, USER_ID } from "./agent-worker-test-kit.ts";

const ENV_NAMES_MUTATED_BY_AGENT_WORKER_TESTS = [
  "USE_VERCEL_SANDBOX",
  "VERCEL_SANDBOX_WORKSPACE_NAMESPACE",
  "SANDBOX_PROXY_PUBLIC_BASE_URL",
  "CURSOR_PROVIDER_ENABLED",
  "CURSOR_ROUTE_IN_ISOLATED",
  "SOMIC_SCRIPTED_TURNS",
  PROVIDER_AUTH_STAGING_FAKE_PROVIDER_ENABLED_ENV,
  SOMIC_CURSOR_FAKE_BROKER_ENV,
  SOMIC_CURSOR_FAKE_BROKER_MODE_ENV,
] as const;

/**
 * Runtime env vars are process state, and a case that flips one restores it in
 * its own `finally`. A helper that throws while still SETTING UP never reaches
 * one: `runChatContextRestoreFailureScenario` sets `USE_VERCEL_SANDBOX=true`
 * before it builds the scenario, and only restores it inside the returned
 * `run()`. When its setup threw, the flag survived for the rest of the process
 * and 78 later cases failed with "Durable sandbox provider admission pool is
 * unavailable" — pointing at worker code they never exercised. Restoring the
 * baseline per case makes one broken case cost exactly one failure.
 */
export function installAgentWorkerEnvBaseline(): void {
  const baselineEnv = new Map(ENV_NAMES_MUTATED_BY_AGENT_WORKER_TESTS.map((name) => [name, process.env[name]]));
  afterEach(async () => {
    for (const [name, value] of baselineEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

export async function withHostRuntime<T>(run: () => Promise<T>): Promise<T> {
  const prior = process.env.USE_VERCEL_SANDBOX;
  process.env.USE_VERCEL_SANDBOX = "false";
  try {
    return await run();
  } finally {
    if (prior === undefined) delete process.env.USE_VERCEL_SANDBOX;
    else process.env.USE_VERCEL_SANDBOX = prior;
  }
}

export function personalCodexSelection(): ProviderAuthSelectionRow {
  return {
    id: "10000000-0000-4000-8000-000000000001",
    agent_session_id: SESSION_ID,
    message_id: MESSAGE_ID,
    provider: "codex",
    auth_source: "user_subscription",
    actor_user_id_snapshot: USER_ID,
    account_id_snapshot: "20000000-0000-4000-8000-000000000002",
    account_label_snapshot: "Personal Codex",
    auth_epoch_snapshot: "30000000-0000-4000-8000-000000000003",
    funding_source: "personal_subscription",
    selection_reason: null,
    created_at: new Date().toISOString(),
  };
}

/** Minimal query-capable pool for unit turns that do not inspect DB rows. */
export function classicEngineUnitPool(): AgentWorkerDeps["pool"] {
  return { query: async () => ({ rows: [{ engine: "classic" }] }) } as never;
}

export function mockQuery(messages: SDKMessage[], { throwAfter }: { throwAfter?: number } = {}): QueryFn {
  return () => {
    async function* gen(): AsyncIterable<SDKMessage> {
      for (let i = 0; i < messages.length; i++) {
        yield messages[i]!;
        if (throwAfter !== undefined && i + 1 === throwAfter) {
          throw new Error("sdk explode");
        }
      }
    }
    return gen() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
  };
}

export function recordingQuery(
  messages: SDKMessage[],
  onOptions: (options: Parameters<QueryFn>[0]["options"]) => void,
): QueryFn {
  return (params) => {
    onOptions(params.options);
    async function* gen(): AsyncIterable<SDKMessage> {
      for (const message of messages) yield message;
    }
    return gen() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
  };
}

export class FakeRuntimeTokenStore implements RuntimeTokenStore {
  readonly issued: IssueRuntimeTokenInput[] = [];
  readonly revoked: string[] = [];
  /** Turn-start sweeps, in call order, with how many tokens had been issued when each ran. */
  readonly turnStartSweeps: { sessionId: string; exceptTurnId: string; issuedBefore: number }[] = [];

  async issue(input: IssueRuntimeTokenInput): Promise<IssuedRuntimeToken> {
    this.issued.push(input);
    return {
      id: `tok-${this.issued.length}`,
      token: `rt_worker_${this.issued.length}`,
      expiresAt: new Date(Date.now() + 60_000),
    };
  }

  async issueHeartbeatSuccessor(): Promise<null> {
    return null;
  }

  async verify(_input: VerifyRuntimeTokenInput): Promise<VerifyRuntimeTokenResult> {
    return { ok: false, reason: "not_found" };
  }

  async verifyRunnerCommand(): Promise<VerifyRuntimeTokenResult> {
    return { ok: false, reason: "not_found" };
  }

  async verifyAndConsume(_input: VerifyRuntimeTokenInput): Promise<VerifyRuntimeTokenResult> {
    return { ok: false, reason: "not_found" };
  }

  async revokeForServer(_serverId: string): Promise<number> {
    return 0;
  }

  async revokeOlderHeartbeatTokens(): Promise<number> {
    return 0;
  }

  async revokeSessionTurnTokens(input: { sessionId: string; exceptTurnId: string }): Promise<number> {
    this.turnStartSweeps.push({ ...input, issuedBefore: this.issued.length });
    return 0;
  }

  async revoke(id: string): Promise<void> {
    this.revoked.push(id);
  }
}

export class SiteManagementRevokeFailureTokenStore extends FakeRuntimeTokenStore {
  failedRevocations = 0;

  override async revoke(id: string): Promise<void> {
    const issueIndex = Number(id.replace("tok-", "")) - 1;
    if (this.issued[issueIndex]?.audience === "site.management") {
      this.failedRevocations += 1;
      throw new Error("forced site-management revoke failure");
    }
    await super.revoke(id);
  }
}

export function fakeRunnerTransport(): RunnerRpcTransport {
  return {
    async fetch(_url, init) {
      const body = JSON.parse(String(init.body ?? "{}")) as { method?: string };
      if (body.method === "health")
        return Response.json({
          ok: true,
          result: {
            ok: true,
            workspace_root: "/srv/project",
            filesystem_confinement_readiness: {
              ...EXPECTED_FILESYSTEM_CONFINEMENT_READINESS,
              executable_sha256: "a".repeat(64),
            },
          },
        });
      if (body.method === "readFile") return Response.json({ ok: true, result: { content_base64: null } });
      if (body.method === "exists") return Response.json({ ok: true, result: { exists: false } });
      if (body.method === "runCommand") {
        return Response.json({ ok: true, result: { exit_code: 0, stdout: "", stderr: "" } });
      }
      if (body.method === "runCommandDetached") return Response.json({ ok: true, result: { cmd_id: "cmd-worker" } });
      if (body.method === "logs")
        return Response.json({ ok: true, result: { entries: [], next_cursor: null, done: true } });
      if (body.method === "wait") return Response.json({ ok: true, result: { exit_code: 0 } });
      if (body.method === "kill") return Response.json({ ok: true, result: {} });
      return Response.json({ ok: true, result: {} });
    },
  };
}

export function interruptibleQuery(): { queryFn: QueryFn; readonly started: boolean; readonly interrupted: boolean } {
  const state: { started: boolean; interrupted: boolean; release: (() => void) | null } = {
    started: false,
    interrupted: false,
    release: null,
  };
  const queryFn: QueryFn = () => {
    state.started = true;
    const interrupted = new Promise<void>((resolve) => {
      state.release = resolve;
    });
    async function* gen(): AsyncIterable<SDKMessage> {
      yield initMsg("sdk-INTERRUPT");
      await interrupted;
      if (!state.interrupted) yield assistantText("should not complete after interrupt");
    }
    const it = gen() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
    it.interrupt = async () => {
      state.interrupted = true;
      state.release?.();
    };
    return it;
  };
  return {
    queryFn,
    get started() {
      return state.started;
    },
    get interrupted() {
      return state.interrupted;
    },
  };
}

export function initMsg(
  sessionId = "sdk-sess-AA",
  metadata: {
    tools?: string[];
    mcpServers?: { name: string; status: string }[];
  } = {},
): SDKMessage {
  return {
    type: "system",
    subtype: "init",
    agents: [],
    apiKeySource: "user",
    claude_code_version: "2.1.140",
    cwd: agentWorkerArtifactsRoot(),
    tools: metadata.tools ?? [],
    mcp_servers: metadata.mcpServers ?? [],
    model: "claude-opus-4-7",
    permissionMode: "default",
    slash_commands: [],
    output_style: "default",
    skills: [],
    plugins: [],
    uuid: "u",
    session_id: sessionId,
  } as unknown as SDKMessage;
}

export function assistantText(text: string, messageId = "u"): SDKMessage {
  return {
    type: "assistant",
    message: { id: messageId, role: "assistant", content: [{ type: "text", text }] },
    parent_tool_use_id: null,
    uuid: messageId,
    session_id: "sdk-sess-AA",
  } as unknown as SDKMessage;
}

export function assistantMessageStart(messageId = "provider-message-1"): SDKMessage {
  return {
    type: "stream_event",
    event: {
      type: "message_start",
      message: { id: messageId },
    },
    parent_tool_use_id: null,
    uuid: "stream-event-start",
    session_id: "sdk-sess-AA",
  } as unknown as SDKMessage;
}

export function assistantTextDelta(text: string): SDKMessage {
  return {
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    },
    parent_tool_use_id: null,
    uuid: "stream-event-delta",
    session_id: "sdk-sess-AA",
  } as unknown as SDKMessage;
}

export function resultSuccess(
  sessionId = "sdk-sess-AA",
  usage: Record<string, number> = { input_tokens: 120, output_tokens: 40 },
): SDKMessage {
  return {
    type: "result",
    subtype: "success",
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    num_turns: 1,
    result: "ok",
    session_id: sessionId,
    total_cost_usd: 0,
    usage: usage as never,
    uuid: "u",
  } as unknown as SDKMessage;
}

export function resultError(
  sessionId = "sdk-sess-AA",
  usage: Record<string, number> = { input_tokens: 120, output_tokens: 40 },
): SDKMessage {
  return {
    type: "result",
    subtype: "error_during_execution",
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: true,
    num_turns: 1,
    session_id: sessionId,
    total_cost_usd: 0.0042,
    message: "sdk failed after usage",
    usage: usage as never,
    uuid: "u",
  } as unknown as SDKMessage;
}

export function fakeCostAggregator(onCodexUsageCumulative?: (value: Record<string, unknown>) => void) {
  const tokenUsage: Array<Parameters<CostAggregator["recordTokenUsage"]>> = [];
  const tokenAttemptUsage: unknown[][] = [];
  const persistedTokenAttempts = new Set<string>();
  const imageUsage: Array<Parameters<CostAggregator["recordImageGenCost"]>> = [];
  const sandboxUsage: Array<Parameters<CostAggregator["recordSandboxComputeCost"]>> = [];
  const connectorUsage: Array<Parameters<CostAggregator["recordConnectorUsageCost"]>> = [];
  return {
    tokenUsage,
    tokenAttemptUsage,
    imageUsage,
    sandboxUsage,
    connectorUsage,
    costAggregator: {
      recordQualityFastPathHit() {},
      getQualityFastPathHits() {
        return 0;
      },
      recordTokenUsage(...args) {
        tokenUsage.push(args);
        return {
          run_id: args[0],
          model: args[1],
          input_tokens: args[2],
          output_tokens: args[3],
          cache_creation_input_tokens: args[5] ?? 0,
          cache_read_input_tokens: args[6] ?? 0,
          cost_usd: args[7] ?? 0,
          studio_billable_cost_usd: args[7] ?? 0,
          cost_usd_source: args[7] === undefined ? "local_estimate" : "sdk",
          recorded_at: new Date().toISOString(),
        };
      },
      async recordTokenUsageAttempt(...args: unknown[]) {
        tokenAttemptUsage.push(args);
        const attempt = args.at(-1) as
          | {
              messageId: string;
              attemptIndex: number;
              occurrenceKey: string;
              codexUsageCumulative?: Record<string, unknown> | null;
            }
          | undefined;
        const attemptKey = `${attempt?.messageId}:${attempt?.attemptIndex}:${attempt?.occurrenceKey}`;
        const inserted = !persistedTokenAttempts.has(attemptKey);
        persistedTokenAttempts.add(attemptKey);
        if (inserted && attempt?.codexUsageCumulative) onCodexUsageCumulative?.(attempt.codexUsageCumulative);
        return {
          entry: {
            run_id: String(args[0]),
            model: String(args[1]),
            input_tokens: Number(args[2]),
            output_tokens: Number(args[3]),
            cache_creation_input_tokens: Number(args[5] ?? 0),
            cache_read_input_tokens: Number(args[6] ?? 0),
            cost_usd: Number(args[7] ?? 0),
            studio_billable_cost_usd: Number(args[7] ?? 0),
            cost_usd_source: args[7] === undefined ? "local_estimate" : "sdk",
            recorded_at: new Date().toISOString(),
          },
          inserted,
        };
      },
      recordImageGenCost(...args) {
        imageUsage.push(args);
        const [runId, model, costUsd] = args;
        return {
          run_id: runId,
          model,
          cost_usd: costUsd,
          studio_billable_cost_usd: costUsd,
          recorded_at: new Date().toISOString(),
        };
      },
      recordConnectorUsageCost(...args) {
        connectorUsage.push(args);
        const [sessionId, model, costUsd] = args;
        return {
          run_id: sessionId,
          model,
          cost_usd: costUsd,
          studio_billable_cost_usd: costUsd,
          recorded_at: new Date().toISOString(),
        };
      },
      recordSandboxComputeCost(...args) {
        sandboxUsage.push(args);
        const [sessionId, costUsd] = args;
        return {
          run_id: sessionId,
          model: "vercel_sandbox",
          cost_usd: costUsd,
          studio_billable_cost_usd: costUsd,
          recorded_at: new Date().toISOString(),
        };
      },
      getRunCost() {
        return {
          run_id: SESSION_ID,
          claude_tokens: { input_tokens: 0, output_tokens: 0, cost_usd: 0, calls: 0 },
          image_gen: { count: 0, cost_usd: 0 },
          sandbox_compute: { count: 0, cost_usd: 0 },
          connector_usage: { count: 0, cost_usd: 0 },
          total_usd: 0,
        };
      },
      getSessionCostUsd() {
        return 0;
      },
      getTotalCost() {
        return 0;
      },
      getCostBreakdown() {
        return {
          claude_tokens: { input_tokens: 0, output_tokens: 0, cost_usd: 0, calls: 0 },
          image_gen: { count: 0, cost_usd: 0 },
          sandbox_compute: { count: 0, cost_usd: 0 },
          connector_usage: { count: 0, cost_usd: 0 },
          total_usd: 0,
        };
      },
      reset() {},
    } as CostAggregator,
  };
}

export function transcriptMessageEnvelope(seq: number, role: "assistant" | "user", text: string): AgentEventEnvelope {
  return {
    id: `transcript-${seq}`,
    session_id: SESSION_ID,
    seq,
    role,
    message_type: "message",
    content: { type: "message", role, text },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}
export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/**
 * A session store backed by N distinct sessions, each with its own status
 * history. Concurrency tests need separate sessions because a single session
 * never has two in-flight turns — the worker keys interrupts + abort
 * controllers by sessionId, so sharing one id would mask cross-turn collisions.
 */
export function multiSessionStore(count: number) {
  const sessions = new Map<string, AgentSession>();
  const statusHistories = new Map<string, AgentSessionStatus[]>();
  const sessionIds: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = `00000000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`;
    sessionIds.push(id);
    sessions.set(id, {
      id,
      task_id: TASK_ID,
      provider: "claude",
      provider_session_id: null,
      provider_options: {},
      cwd_path: join(agentWorkerArtifactsRoot(), TASK_ID),
      status: "idle",
      created_at: new Date(),
      updated_at: new Date(),
      last_message_at: null,
      failure_count: 0,
      turn_count: 0,
      codex_usage_cumulative: null,
    });
    statusHistories.set(id, []);
  }
  return {
    sessionIds,
    statusOf(id: string): AgentSessionStatus[] {
      return statusHistories.get(id) ?? [];
    },
    store: {
      async getById(id: string) {
        const s = sessions.get(id);
        return s ? { ...s } : null;
      },
      async getByTask() {
        return { ...sessions.get(sessionIds[0]!)! };
      },
      async getOrCreate() {
        return { ...sessions.get(sessionIds[0]!)! };
      },
      async setStatus(id: string, s: AgentSessionStatus) {
        const session = sessions.get(id);
        if (session) session.status = s;
        statusHistories.get(id)?.push(s);
      },
      async updateProviderSessionId(id: string, providerSessionId: string | null) {
        const session = sessions.get(id);
        if (session) session.provider_session_id = providerSessionId;
      },
      async updateRuntimeCapabilityPromptDigest(id: string, digest: string) {
        const session = sessions.get(id);
        if (session) session.provider_options[RUNTIME_CAPABILITY_PROMPT_DIGEST_OPTION] = digest;
      },
      async updateCodexUsageCumulative(id: string, cumulative: Record<string, unknown>) {
        const session = sessions.get(id);
        if (session) session.codex_usage_cumulative = cumulative;
      },
      async appendMessage() {},
      async settleTerminalBundle(input) {
        const session = sessions.get(input.sessionId);
        if (!session) {
          return {
            durable: false as const,
            ownsTerminalSettlement: false as const,
            effectiveTerminalStatus: null,
            messages: [],
            pushTransition: { flipped: false as const },
            turnOutcomeRecorded: false,
          };
        }
        if (input.onlyIfInFlight !== false && session.status !== "queued" && session.status !== "running") {
          const durable =
            session.status === "idle" ||
            session.status === "awaiting_user" ||
            session.status === "interrupted" ||
            session.status === "error" ||
            session.status === "archived";
          return {
            durable,
            ownsTerminalSettlement: false as const,
            effectiveTerminalStatus: null,
            messages: [],
            pushTransition: { flipped: false as const },
            turnOutcomeRecorded: false,
          };
        }
        session.status = input.status;
        statusHistories.get(input.sessionId)?.push(input.status);
        if (input.turnOutcome) {
          session.turn_count += 1;
          session.failure_count = input.turnOutcome.failed ? session.failure_count + 1 : 0;
        }
        return {
          durable: true as const,
          ownsTerminalSettlement: true as const,
          effectiveTerminalStatus: input.status,
          messages: input.messages.map((message, index) => ({
            inserted: true,
            envelope: { ...message, id: `${input.turnId}-${index}`, seq: index + 1 } as AgentEventEnvelope,
          })),
          pushTransition: { flipped: false as const },
          turnOutcomeRecorded: input.turnOutcome !== undefined,
        };
      },
      async updateLifecycleTiming() {
        return true;
      },
      async loadMessages() {
        return [];
      },
      async latestSeq() {
        return 0;
      },
      async recordTurnOutcome(id: string, { failed }: { failed: boolean }) {
        const session = sessions.get(id);
        if (session) {
          session.turn_count += 1;
          session.failure_count = failed ? session.failure_count + 1 : 0;
          return { failureCount: session.failure_count, turnCount: session.turn_count };
        }
        return { failureCount: 0, turnCount: 0 };
      },
    } satisfies AgentSessionStore,
  };
}
