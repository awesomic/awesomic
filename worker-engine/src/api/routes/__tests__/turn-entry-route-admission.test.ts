/**
 * Every door that queues an agent turn goes through route admission.
 *
 * `assertCursorTurnAllowed` calls itself "the single gate for firing a Cursor
 * turn — shared by EVERY turn-entry path", and #1797 requires provider, model,
 * effort and capability to be validated BEFORE anything is queued. Nothing
 * proved either claim. Comment Send-to-AI — single pin, batched pins, and the
 * legacy element-comment route — claimed a session and queued a turn with no
 * admission at all: a provider/model/effort selection `POST /agent/message`
 * refuses could still reach a provider, and a Cursor comment turn met neither
 * the feature gate nor the monthly spend cap.
 *
 * Two halves, because one alone rots:
 *
 *   1. The behavioural half drives the three comment doors and proves an
 *      inadmissible route is refused before the session is claimed, the task's
 *      stored provider is rewritten, or the turn is queued — and that an
 *      admitted route is what the session and the queue job actually carry.
 *   2. The census half enumerates every production `enqueueAgentTurn` call site
 *      in the worker tree and requires each one to reach the admission module,
 *      or to be a declared exemption with a reason. A fourth door added
 *      tomorrow fails here instead of shipping unadmitted, which is the part
 *      that was missing when this gap opened.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { SOMIC_SCHEDULE_MCP_SERVER } from "@/agent/capabilities/schedule-tool.ts";
import {
  AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD,
  AGENT_MESSAGE_ROUTE_DECISION_FIELD,
} from "@/agent/message-execution-context.ts";
import { parseStoredRouteDecision } from "@/agent/model-capabilities/persistence.ts";
import { acquiredRuntimeRouteFacts, providerCredentialEnvKeys } from "@/agent/route-facts.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { assertStoredRoutesStillHold } from "@/queue/turn-route-revalidation.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { createAgentCommentSendAsMessageHandler, createAgentCommentsBatchSendHandler } from "../agent-comments.ts";
import { createCommentSendAsMessageHandler } from "../comments-send-as-message.ts";

const TEAM = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const TASK = "33333333-3333-4333-8333-333333333333";
const COMMENT = "44444444-4444-4444-8444-444444444444";
const RUN = "66666666-6666-4666-8666-666666666666";


function ctx(): AuthContext {
  return {
    userId: USER,
    email: "u@example.com",
    name: "u",
    userRole: "user",
    sessionToken: "token",
    teamId: TEAM,
    teamName: "T",
    teamRole: "member",
  };
}

interface RecordedPool {
  pool: PgPool;
  sql: string[];
}

/**
 * The task's live agent session plus the standing ask recorded on its last user
 * message. Cursor-first routing makes those differ: the session is claimed as
 * `cursor` while the user's ask stays native.
 */
interface LiveSession {
  provider: string;
  model: string;
  askedProvider?: string;
  askedModel?: string;
  /** The reasoning tier recorded on that message, when the chat chose one. */
  reasoningEffort?: string;
}

/** Per-case knobs: switch the provider from the request body, and break the
 *  write that switch performs. */
interface DoorOptions {
  bodyProvider?: string;
  failProviderUpdate?: boolean;
}

/**
 * A pool that answers only the reads these doors make on the way to admission.
 * Every write is recorded and answered with nothing, so "the refusal mutated
 * the task" is observable rather than assumed.
 */
function recordingPool(provider: string, session: LiveSession | null = null, failProviderUpdate = false): RecordedPool {
  const sql: string[] = [];
  const pool = {
    query: async (text: string) => {
      sql.push(text);
      if (text.includes("AS group_codex_route"))
        return { rows: [{ codex_route: "standard", group_codex_route: null }] };
      if (failProviderUpdate && text.includes("UPDATE tasks SET agent_provider")) {
        throw new Error("connection terminated unexpectedly");
      }
      if (text.includes("FROM agent_messages")) {
        if (session?.askedProvider === undefined && session?.reasoningEffort === undefined) return { rows: [] };
        return {
          rows: [
            {
              content: {
                executionContext: {
                  provider: session.provider,
                  model: session.model,
                  ...(session.askedProvider === undefined
                    ? {}
                    : { requestedProvider: session.askedProvider, requestedModel: session.askedModel }),
                  ...(session.reasoningEffort === undefined ? {} : { reasoningEffort: session.reasoningEffort }),
                },
              },
            },
          ],
        };
      }
      if (text.includes("FROM agent_sessions")) {
        return {
          rows:
            session === null ? [] : [{ id: "session-1", provider: session.provider, requested_model: session.model }],
        };
      }
      if (text.includes("SELECT created_by, team_id, project_id, kind, parent_task_id FROM tasks")) {
        return { rows: [{ created_by: USER, team_id: TEAM, project_id: null }] };
      }
      if (text.includes("FROM runs r JOIN tasks t")) {
        return { rows: [{ created_by: USER, team_id: TEAM }] };
      }
      if (text.includes("FROM agent_task_comments c") || text.includes("FROM element_comments c")) {
        return {
          rows: [
            {
              id: COMMENT,
              run_id: RUN,
              task_id: TASK,
              text: "make the hero bigger",
              x: 10,
              y: 20,
              viewport: "desktop",
              target_path: "index.html",
              target_artifact_phase: null,
              page_slug: "index",
              agent_provider: provider,
              team_id: TEAM,
              project_id: null,
            },
          ],
        };
      }
      if (text.includes("LEFT JOIN projects p ON p.id = t.project_id")) {
        return { rows: [{ project_id: null, workspace_model_enabled: false }] };
      }
      return { rows: [] };
    },
  } as unknown as PgPool;
  return { pool, sql };
}

interface DoorSpy {
  claims: { provider: string; requestedModel: string | null }[];
  enqueued: { model?: string; requestedProvider?: string; reasoningEffort?: string }[];
  /** The execution context written onto the comment's user message. */
  recorded: Record<string, unknown>[];
  released: number;
  /** The persisted user-message content, which is where the route decision lands. */
  messages: Record<string, unknown>[];
}

/**
 * The three doors, each reduced to "run it and tell me what it claimed and
 * queued". They are exercised together because the gap was identical in all
 * three: fixing one and leaving the others is the failure this file guards.
 */
function doors(
  provider: string,
  session: LiveSession | null = null,
  caseOptions: DoorOptions = {},
): {
  name: string;
  run: () => Promise<Response>;
  spy: DoorSpy;
  sql: string[];
}[] {
  return [
    { name: "single comment Send-to-AI", batch: false, legacy: false },
    { name: "batched comment Send-to-AI", batch: true, legacy: false },
    { name: "legacy element-comment Send-to-AI", batch: false, legacy: true },
  ].map((door) => {
    const { pool, sql } = recordingPool(provider, session, caseOptions.failProviderUpdate === true);
    const spy: DoorSpy = { claims: [], enqueued: [], released: 0, messages: [], recorded: [] };
    const queue = {
      enqueueAgentTurn: async (input: { model?: string; requestedProvider?: string; reasoningEffort?: string }) => {
        spy.enqueued.push(input);
      },
    };
    const store = {
      latestSeq: async () => 0,
      appendMessage: async (envelope: { content: Record<string, unknown> }) => {
        spy.messages.push(envelope.content);
        spy.recorded.push((envelope.content.executionContext ?? {}) as Record<string, unknown>);
      },
    };
    const options = {
      artifactsRoot: "/artifacts",
      claimSession: (async (_pool: unknown, input: { provider: string; requestedModel: string | null }) => {
        spy.claims.push({ provider: input.provider, requestedModel: input.requestedModel });
        return {
          alreadyRunning: false,
          session: { id: "session-1", cwd_path: "/artifacts/task", provider: input.provider, requested_model: null },
          releaseToken: { taskId: TASK, sessionId: "session-1", claimNonce: "n" },
          expiredCompactionEvent: null,
        };
      }) as never,
      seedWorkspace: (async () => ({ cwdPath: "/artifacts/task", seededFiles: [], provenance: [] })) as never,
      releaseClaim: (async () => {
        spy.released += 1;
      }) as never,
    };
    const bus = { publish() {} } as never;
    const body = caseOptions.bodyProvider ? { provider: caseOptions.bodyProvider } : {};
    const request = (payload: unknown) =>
      new Request("http://localhost/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });

    if (door.legacy) {
      const handler = createCommentSendAsMessageHandler(pool, store as never, queue as never, bus, options);
      return { name: door.name, spy, sql, run: () => handler(request(body), COMMENT, ctx()) };
    }
    if (door.batch) {
      const handler = createAgentCommentsBatchSendHandler(pool, store as never, queue as never, bus, options);
      return {
        name: door.name,
        spy,
        sql,
        run: () => handler(request({ ...body, comment_ids: [COMMENT] }), TASK, ctx()),
      };
    }
    const handler = createAgentCommentSendAsMessageHandler(pool, store as never, queue as never, bus, options);
    return { name: door.name, spy, sql, run: () => handler(request(body), COMMENT, ctx()) };
  });
}

/**
 * Every provider a route can name, as a runtime list.
 *
 * `satisfies Record<AgentProviderId, true>` is the point: a provider added to
 * the union without a line here fails to compile, so the credential table below
 * cannot silently stop covering a route these cases can take. There is no
 * production list to import — nothing in the worker enumerates providers — and
 * exporting one only a test reads would be dead on arrival.
 */
const ROUTABLE_PROVIDERS = Object.keys({
  claude: true,
  codex: true,
  opencode: true,
  cursor: true,
} satisfies Record<AgentProviderId, true>) as readonly AgentProviderId[];

describe("comment Send-to-AI is admitted before it is queued", () => {
  const savedCursorEnabled = process.env.CURSOR_PROVIDER_ENABLED;
  const savedRoutingEnabled = process.env.CURSOR_ROUTING_ENABLED;
  const savedSandbox = process.env.USE_VERCEL_SANDBOX;
  // Every credential the resolver can consult, saved before the suite edits it.
  const savedCredentials = new Map(
    ROUTABLE_PROVIDERS.flatMap((provider) =>
      providerCredentialEnvKeys(provider).map((key) => [key, process.env[key]] as const),
    ),
  );

  beforeEach(() => {
    process.env.CURSOR_ROUTING_ENABLED = "false";
    // These cases prove ADMISSION — which door cuts the decision, and what it
    // does with the answer. They are not auth-discovery cases, so every route
    // they take must be authenticated for the assertion to mean anything.
    //
    // Admission now cuts its decision against route FACTS, and
    // `providerAuthAvailable` reads service credentials from the environment.
    // A developer machine has them in `worker-engine/.env` and CI does not, so
    // an ambient credential made these cases pass locally and refuse in CI with
    // `auth_unavailable` — first for Cursor, then for Claude behind it.
    //
    // Declaring the whole table rather than the key that happened to fail keeps
    // that from recurring one provider at a time: a case that routes somewhere
    // new is authenticated already, and a renamed or added credential key
    // arrives here through `providerCredentialEnvKeys` instead of drifting.
    for (const key of savedCredentials.keys()) process.env[key] = `test-${key.toLowerCase()}`;

    // The runtime fact, for the same reason as the credentials above.
    //
    // `creationRouteFacts` derives the runtime from
    // `loadConfigSafe().useVercelSandbox`, and a Cursor model declares
    // `requiresIsolatedRuntime`. A developer machine sets USE_VERCEL_SANDBOX in
    // `worker-engine/.env`, so a Cursor route resolved to `isolated_sandbox`
    // and was admitted; CI sets nothing, so the same route resolved to `host`
    // and was refused with `runtime_capability_missing`.
    //
    // This is the same fault as the credential one, one fact further in:
    // admission's answer is derived from the ENVIRONMENT, and anything this
    // suite leaves ambient is silently supplied by whoever runs it. These cases
    // ask which door cuts the decision and what it does with the answer — so
    // every environment input that admission reads is pinned here, and none of
    // them is an assertion.
    process.env.USE_VERCEL_SANDBOX = "true";
  });

  afterEach(() => {
    if (savedCursorEnabled === undefined) delete process.env.CURSOR_PROVIDER_ENABLED;
    else process.env.CURSOR_PROVIDER_ENABLED = savedCursorEnabled;
    if (savedRoutingEnabled === undefined) delete process.env.CURSOR_ROUTING_ENABLED;
    else process.env.CURSOR_ROUTING_ENABLED = savedRoutingEnabled;
    if (savedSandbox === undefined) delete process.env.USE_VERCEL_SANDBOX;
    else process.env.USE_VERCEL_SANDBOX = savedSandbox;
    for (const [key, value] of savedCredentials) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("a Cursor turn the feature gate refuses never reaches a session, the task row, or the queue", async () => {
    // The task's stored provider is `cursor` because a chat turn selected it
    // while the provider was enabled. `POST /agent/message` refuses the next
    // one the moment it is switched off; these doors used to queue it anyway,
    // uncapped and ungated, because they called no admission at all.
    delete process.env.CURSOR_PROVIDER_ENABLED;

    for (const door of doors("cursor")) {
      let refusal: unknown;
      try {
        await door.run();
      } catch (error) {
        refusal = error;
      }
      expect(refusal, `${door.name} must refuse an unavailable Cursor route`).toBeInstanceOf(Error);
      expect((refusal as Error).message).toContain("provider is not available");
      // Refused before every side effect, not after some of them.
      expect(door.spy.enqueued, `${door.name} must queue nothing`).toEqual([]);
      expect(door.spy.claims, `${door.name} must claim no session`).toEqual([]);
      expect(door.sql.filter((text) => text.includes("UPDATE tasks SET agent_provider"))).toEqual([]);
    }
  });



  test("a comment on a chat whose model has since retired runs on its successor", async () => {
    for (const [stored, successor] of [
      ["claude-fable-5", "claude-fable-5-2"],
      ["claude-fable-5-1", "claude-fable-5-2"],
      ["claude-sonnet-5", "claude-sonnet-5-5"],
      ["claude-haiku-4-5", "claude-haiku-5-5"],
    ] as const) {
      for (const door of doors("claude", { provider: "claude", model: stored })) {
        const response = await door.run();
        expect(response.status, door.name).toBe(202);
        expect(door.spy.claims, door.name).toEqual([{ provider: "claude", requestedModel: successor }]);
        expect(door.spy.enqueued[0]?.model, door.name).toBe(successor);
      }
    }
  });

  test("a comment on a chat on a replay-only model with no successor keeps that model", async () => {
    for (const door of doors("claude", { provider: "claude", model: "claude-sonnet-4-6" })) {
      const response = await door.run();
      expect(response.status, door.name).toBe(202);
      expect(door.spy.enqueued[0]?.model, door.name).toBe("claude-sonnet-4-6");
    }
  });

  test("a model is never carried across a provider change", async () => {
    process.env.CURSOR_PROVIDER_ENABLED = "true";

    // The live session runs Cursor while the task now asks for Claude. That
    // change replaces the session, and inheriting its model here would refuse a
    // legitimate send as "model is not supported for provider".
    for (const door of doors("claude", { provider: "cursor", model: "cursor/gemini-3.8-flash-high" })) {
      const response = await door.run();
      expect(response.status, door.name).toBe(202);
      expect(door.spy.claims, door.name).toEqual([{ provider: "claude", requestedModel: "claude-sonnet-5-5" }]);
    }
  });

  test("a Cursor-routed chat keeps its native model on the next comment turn", async () => {
    process.env.CURSOR_ROUTING_ENABLED = "false";
    process.env.CURSOR_PROVIDER_ENABLED = "true";

    // Cursor-first routing keeps `tasks.agent_provider` on the user's NATIVE
    // selection while claiming the session as `cursor`. Reading the model off
    // the session's own provider therefore drops a custom native model on every
    // routed chat — the same silent substitution, one hop further along.
    const routedSession = {
      provider: "cursor",
      model: "cursor/claude-opus-5",
      askedProvider: "claude",
      askedModel: "claude-opus-5-5",
    };
    for (const door of doors("claude", routedSession)) {
      const response = await door.run();
      expect(response.status, door.name).toBe(202);
      expect(door.spy.claims, door.name).toEqual([{ provider: "claude", requestedModel: "claude-opus-5-5" }]);
      expect(door.spy.enqueued[0]?.model, door.name).toBe("claude-opus-5-5");
    }
  });

  test("the chat's standing reasoning tier is what runs, on all three doors", async () => {
    // A comment has no tier picker either, so dropping the chat's tier is the
    // same defect as dropping its model — except the tier has no durable
    // fallback at all. The worker reads one only from the job payload, so an
    // omitted tier does not resolve to a default: Sonnet runs with extended
    // thinking off entirely, at a tier the user never chose.
    const chat = {
      provider: "claude",
      model: "claude-sonnet-5-5",
      askedProvider: "claude",
      askedModel: "claude-sonnet-5-5",
      reasoningEffort: "xhigh",
    };
    for (const door of doors("claude", chat)) {
      const response = await door.run();
      expect(response.status, door.name).toBe(202);
      expect(door.spy.enqueued[0]?.reasoningEffort, door.name).toBe("xhigh");
      // Recorded as well as queued: the next comment or question resume reads
      // its standing tier off this message, so a turn that ran at xhigh and
      // wrote nothing would lose the tier one turn later instead of now.
      expect(door.spy.recorded[0], door.name).toMatchObject({ reasoningEffort: "xhigh" });
    }
  });

  test("a chat that never chose a tier does not acquire one", async () => {
    // Absent must stay absent. Inventing a tier here is the same substitution
    // as dropping one, pointing the other way.
    for (const door of doors("claude", { provider: "claude", model: "claude-sonnet-5-5" })) {
      const response = await door.run();
      expect(response.status, door.name).toBe(202);
      expect(door.spy.enqueued[0]?.reasoningEffort, door.name).toBeUndefined();
      expect(door.spy.recorded[0], door.name).not.toHaveProperty("reasoningEffort");
    }
  });

  test("a tier is never carried across a provider change", async () => {
    // The task now asks for Codex while the chat's stored ask is a Claude
    // model at xhigh. That model is not inherited, and neither is the tier it
    // was chosen for: pairing it with Codex's default model would admit a
    // combination the user never made.
    const chat = {
      provider: "claude",
      model: "claude-sonnet-5-5",
      askedProvider: "claude",
      askedModel: "claude-sonnet-5-5",
      reasoningEffort: "xhigh",
    };
    for (const door of doors("codex", chat)) {
      const response = await door.run();
      expect(response.status, door.name).toBe(202);
      expect(door.spy.enqueued[0]?.reasoningEffort, door.name).toBeUndefined();
    }
  });

  test("a standing tier the model cannot express is refused before the session is claimed", async () => {
    // Effort used to be validated as a bare value, so transcripts exist pairing
    // a tier with a model Studio exposes none for. Admission is where that pair
    // gets an answer, and the answer is a refusal — not a silent drop, and not
    // after a session has been claimed and the task's provider rewritten.
    const chat = {
      provider: "opencode",
      model: "moonshotai/kimi-k3",
      askedProvider: "opencode",
      askedModel: "moonshotai/kimi-k3",
      reasoningEffort: "high",
    };
    for (const door of doors("opencode", chat)) {
      let refusal: unknown;
      try {
        await door.run();
      } catch (error) {
        refusal = error;
      }
      expect(refusal, `${door.name} must refuse the pair`).toBeInstanceOf(Error);
      expect((refusal as Error).message).toContain("reasoning_effort");
      expect(door.spy.enqueued, `${door.name} must queue nothing`).toEqual([]);
      expect(door.spy.claims, `${door.name} must claim no session`).toEqual([]);
      expect(door.sql.filter((text) => text.includes("UPDATE tasks SET agent_provider"))).toEqual([]);
    }
  });

  test("a Cursor-routed chat keeps the tier its native ask was admitted with", async () => {
    process.env.CURSOR_ROUTING_ENABLED = "false";
    process.env.CURSOR_PROVIDER_ENABLED = "true";

    // The message records the native ask beside the routed execution. The tier
    // belongs to the native pair, and admission judges it there — checking it
    // against `cursor/claude-opus-5-high`, whose row encodes its own tier and
    // offers nothing selectable, would refuse a turn already admitted.
    const routedChat = {
      provider: "cursor",
      model: "cursor/claude-opus-5-high",
      askedProvider: "claude",
      askedModel: "claude-opus-5",
      reasoningEffort: "xhigh",
    };
    for (const door of doors("claude", routedChat)) {
      const response = await door.run();
      expect(response.status, door.name).toBe(202);
      expect(door.spy.enqueued[0]?.reasoningEffort, door.name).toBe("xhigh");
    }
  });

  test("a transcript written before requested provenance still keeps its tier", async () => {
    // Older rows recorded only the effective side. The tier on them is still
    // the user's choice and still has nowhere else to survive.
    for (const door of doors("claude", { provider: "claude", model: "claude-opus-5-5", reasoningEffort: "high" })) {
      const response = await door.run();
      expect(response.status, door.name).toBe(202);
      expect(door.spy.claims, door.name).toEqual([{ provider: "claude", requestedModel: "claude-opus-5-5" }]);
      expect(door.spy.enqueued[0]?.reasoningEffort, door.name).toBe("high");
    }
  });

  test("a failed provider switch releases the claim instead of wedging the task", async () => {
    process.env.CURSOR_PROVIDER_ENABLED = "true";

    // The task's stored provider is only rewritten AFTER admission, which puts
    // that write on the far side of a committed session claim. Leave it outside
    // the claim's cleanup and one transient database failure strands the task
    // queued with no message and no job, so every later send answers busy.
    for (const door of doors("claude", null, { bodyProvider: "codex", failProviderUpdate: true })) {
      let failure: unknown;
      try {
        await door.run();
      } catch (error) {
        failure = error;
      }
      expect(failure, `${door.name} must surface the write failure`).toBeInstanceOf(Error);
      expect(door.spy.claims, `${door.name} must have claimed a session first`).toHaveLength(1);
      expect(door.spy.released, `${door.name} must release that claim`).toBe(1);
      expect(door.spy.enqueued, `${door.name} must queue nothing`).toEqual([]);
    }
  });

  test("each door persists the admitted decision, and the worker gate revalidates it", async () => {
    // The gap this closes: #2491 made the comment doors ADMIT a route, and
    // admission returns a decision, but `comment-turn-start.ts` wrote every
    // other field of the execution context and dropped that one. The worker
    // then read a row with no decision, treated it as legacy, and skipped the
    // pre-provider revalidation entirely — so the one turn-entry path that had
    // no admission at all was quietly back to trusting itself, and #2492's
    // "refuse a route that stopped holding" promise did not cover it.
    //
    // Asserting the field is present would not have caught that: it has to be
    // a decision the real gate accepts, so this runs the persisted bytes
    // through `assertStoredRoutesStillHold` — the same function the worker
    // calls before it starts a provider.
    process.env.CURSOR_PROVIDER_ENABLED = "true";
    for (const door of doors("claude", { provider: "claude", model: "claude-sonnet-5-5" })) {
      await door.run();

      const [content] = door.spy.messages;
      expect(content, `${door.name} persisted no user message`).toBeDefined();
      const context = content?.[AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD] as Record<string, unknown> | undefined;
      const stored = parseStoredRouteDecision(context?.[AGENT_MESSAGE_ROUTE_DECISION_FIELD]);
      expect(stored, `${door.name} persisted no route decision`).not.toBeNull();
      if (stored === null) throw new Error(`${door.name}: unreachable`);

      // The real gate, over the real persisted decision.
      const gate = (personalCredentialsActive: boolean) =>
        assertStoredRoutesStillHold(
          {
            async query(sql: string) {
              if (sql.includes("FROM agent_messages")) return { rows: [{ content }] };
              return { rows: [] };
            },
          } as unknown as PgPool,
          {
            messageId: "m1",
            scheduledRunExecutionId: undefined,
            // The comment door claimed a Claude session, and the decision it
            // persisted is about that turn.
            session: { sessionProvider: "claude", effectiveModel: null },
            facts: acquiredRuntimeRouteFacts({
              provider: "claude",
              sandboxAcquired: true,
              filesystemPolicyCarried: true,
              deliveredMcpServers: [
                "project_files",
                "browser",
                "studio_docs",
                "imagegen",
                "quality",
                SOMIC_SCHEDULE_MCP_SERVER,
              ],
              personalCredentialsActive,
            }),
          },
        );

      // Admitted, and it names the route it accepted rather than returning
      // nothing — the same acceptance fact the chat path proves.
      expect(await gate(false), door.name).toBe(stored.routeId);

      // And the gate is genuinely live on this row: strip the credential the
      // decision was cut against and the same turn is refused. Without the
      // persisted decision this would pass vacuously, which is exactly how the
      // dropped field stayed invisible.
      const withoutAuth = { ...process.env };
      for (const key of savedCredentials.keys()) delete withoutAuth[key];
      const stripped = acquiredRuntimeRouteFacts({
        provider: "claude",
        sandboxAcquired: true,
        filesystemPolicyCarried: true,
        deliveredMcpServers: [
          "project_files",
          "browser",
          "studio_docs",
          "imagegen",
          "quality",
          SOMIC_SCHEDULE_MCP_SERVER,
        ],
        personalCredentialsActive: false,
        env: withoutAuth,
      });
      await expect(
        assertStoredRoutesStillHold(
          {
            async query(sql: string) {
              if (sql.includes("FROM agent_messages")) return { rows: [{ content }] };
              return { rows: [] };
            },
          } as unknown as PgPool,
          {
            messageId: "m1",
            scheduledRunExecutionId: undefined,
            facts: stripped,
            session: { sessionProvider: "claude", effectiveModel: null },
          },
        ),
      ).rejects.toThrow(/auth_unavailable/);
    }
  });

  test("a native selection still routes natively, so admission did not change the ordinary answer", async () => {
    process.env.CURSOR_PROVIDER_ENABLED = "true";

    for (const door of doors("claude")) {
      const response = await door.run();
      expect(response.status, door.name).toBe(202);
      expect(door.spy.claims, door.name).toEqual([{ provider: "claude", requestedModel: "claude-sonnet-5-5" }]);
    }
  });
});

/* ---------------------------------------------------------------------------
 * The census
 * ------------------------------------------------------------------------ */

const WORKER_SRC = resolve(import.meta.dir, "../../..");
const ADMISSION_MODULE = "src/api/routes/agent-message-route-admission.ts";

/**
 * Turn-entry modules that queue a turn without admitting a route, and why that
 * is correct rather than the gap this file exists to catch.
 *
 * The bar is narrow on purpose: a door is exempt only when it takes NO provider,
 * model or effort from a request — it re-runs a route some admitted door already
 * decided, or receives one only from a caller that admitted it.
 */
const EXEMPT_TURN_ENTRY_MODULES: Record<string, string> = {
  "src/api/routes/agent-question.ts":
    "Resumes a turn that was already admitted. The answer body carries only selected option ids and free text; " +
    "the provider and model come from the claimed session, and the build-preflight variant replays a payload the " +
    "worker froze from the original admitted turn — no production code authors a new one.",
  "src/queue/agent-worker.ts": "Owns `enqueueAgentTurn` itself; it is the queue primitive, not a door into it.",
  "src/main.ts": "Wires the queue primitive into the API's queue interface; it decides nothing about a route.",
  "src/projects/project-chats.ts":
    "Dispatches a destination turn only after an already admitted source turn persists a cross-chat note; it carries " +
    "the source actor metadata and leaves provider/model/effort selection to the destination session.",
  "src/projects/project-chats-delivery-reconciler.ts":
    "Retries a destination turn whose project-chat note already committed; it consumes only the note's server-owned " +
    "queue identity and never admits a new provider, model or effort.",
  "src/tools/mcp-project-chats.ts":
    "Hosts the stdio project-chat tool for an already running provider turn; it receives the source route from the " +
    "host process and accepts no caller-selected provider, model or effort at this boundary.",
  "src/api/lib/agent-message-retry-execution.ts":
    "Executes a retry for POST /agent/message, which admitted the route before calling it, and receives the " +
    "enqueue function as an injected dependency rather than reaching the queue itself.",
  "src/api/lib/agent-turn-first-enqueue.ts":
    "Queues a first turn whose session the caller already claimed after admitting its route: the submit core " +
    "(src/api/lib/agent-turn-submit.ts) and Start task (src/api/routes/task-start.ts) both run resolveAgentTurnInputs " +
    "first and pass the " +
    "admitted model and effort in; the queue arrives as an injected dependency and no request body reaches it.",
};

/**
 * Modules that reach route admission through their own composition rather than
 * the shared entry, with the reason the composition differs.
 */
const ALTERNATE_ADMISSION_MODULES: Record<string, string> = {
  "src/scheduler/start-scheduled-turn.ts":
    "Schedules never receive personal credentials and declare no media picker, so they compose the same policy " +
    "pieces directly: normalizeScheduleModelConfig for effort, then resolveCursorFirstExecutionRoute, " +
    "assertCursorTurnAllowed, assertSupportedModel and billingIdentityFor.",
};

function workerSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "__tests__" || entry === "node_modules") continue;
      workerSourceFiles(full, out);
      continue;
    }
    if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

function suitePath(absolute: string): string {
  return `src/${absolute.slice(WORKER_SRC.length + 1)}`;
}

/** `@/x/y.ts` and `./y.ts` value imports, as suite-relative paths. Type-only
 *  imports are skipped: they erase at build time and cannot carry a call. */
function valueImports(file: string, source: string): string[] {
  const imports: string[] = [];
  for (const match of source.matchAll(/^import\s+(?!type\s)([\s\S]*?)from\s+"([^"]+)";$/gm)) {
    const clause = match[1] ?? "";
    const specifier = match[2] ?? "";
    // `import { type A, type B } from` erases entirely too.
    const names = clause
      .replace(/[{}\s]/g, "")
      .split(",")
      .filter(Boolean);
    if (names.length > 0 && names.every((name) => name.startsWith("type"))) continue;
    if (specifier.startsWith("@/")) imports.push(`src/${specifier.slice(2)}`);
    else if (specifier.startsWith(".")) imports.push(suitePath(resolve(file, "..", specifier)));
  }
  return imports;
}

/** Whether `entry` can reach the admission module through value imports. */
function reachesAdmission(entry: string, sources: Map<string, string>): boolean {
  const seen = new Set<string>([entry]);
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    if (current === ADMISSION_MODULE) return true;
    const source = sources.get(current);
    if (source === undefined) continue;
    for (const next of valueImports(join(WORKER_SRC, current.slice("src/".length)), source)) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return false;
}

describe("every turn-entry door reaches the admission boundary", () => {
  const sources = new Map<string, string>();
  for (const file of workerSourceFiles(WORKER_SRC)) sources.set(suitePath(file), readFileSync(file, "utf8"));

  // A caller of the first-turn enqueue helper is a door too: the helper is exempt below only
  // because every caller admits the route first, which this census then checks.
  const doorModules = [...sources.entries()]
    .filter(([, source]) => source.includes("enqueueAgentTurn(") || source.includes("queueClaimedFirstTurn("))
    .map(([path]) => path)
    .sort();

  test("the census finds the doors it is meant to police", () => {
    // A census that matched nothing would pass every assertion below while
    // proving nothing at all.
    expect(doorModules).toContain("src/api/lib/agent-turn-submit.ts");
    expect(doorModules).toContain("src/api/routes/agent-comments.ts");
    expect(doorModules).toContain("src/api/routes/comments-send-as-message.ts");
    expect(doorModules).toContain("src/scheduler/start-scheduled-turn.ts");
    expect(doorModules).toContain("src/api/routes/task-start.ts");
  });

  test("no module queues a turn without admitting one or declaring why", () => {
    const unadmitted = doorModules.filter((path) => {
      if (path in EXEMPT_TURN_ENTRY_MODULES) return false;
      if (path in ALTERNATE_ADMISSION_MODULES) return false;
      return !reachesAdmission(path, sources);
    });
    expect(unadmitted).toEqual([]);
  });

  test("an exemption cannot be a blank cheque", () => {
    for (const [path, reason] of Object.entries({ ...EXEMPT_TURN_ENTRY_MODULES, ...ALTERNATE_ADMISSION_MODULES })) {
      // A stale entry would silently exempt nothing while looking like cover
      // for something; a one-word reason would exempt everything.
      expect(sources.has(path), `${path} no longer exists`).toBe(true);
      expect(reason.length).toBeGreaterThan(40);
    }
  });

  test("the answer-a-question resume carries no route of its own", () => {
    const source = sources.get("src/api/routes/agent-question.ts") ?? "";
    // The exemption above rests on this: the request body is parsed into
    // exactly two fields, so a caller cannot introduce a provider, model or
    // effort through the resume that admission never saw.
    const body = source.slice(source.indexOf("function validateAnswerBody"));
    expect(body).toContain("selectedOptionIds");
    expect(body).toContain("freeText");
    for (const field of ["provider", "model", "reasoningEffort", "reasoning_effort"]) {
      expect(body, `answer body must not read ${field}`).not.toContain(`b.${field}`);
    }
  });
});
