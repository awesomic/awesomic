/**
 * The chat turn's own route decision: persisted before enqueue, replayed after.
 *
 * #1797 asks for `RouteDecisionV1` "on the message before enqueue" and for
 * every later dispatch to "retain the requested/effective tuple and revalidate
 * only dynamic facts". Schedules had that. The main product path did not: a
 * chat turn recorded requested/effective provenance — enough to DISPLAY what
 * was asked against what ran — and nothing a replay could revalidate or refuse.
 * So no chat turn could prove it ran the route the user chose.
 *
 * These cases pin the three seams that close it: the admission boundary
 * produces one immutable decision or refuses before anything is queued, the
 * message carries it losslessly, and the worker refuses a turn whose stored
 * decision the acquired runtime cannot meet.
 *
 * ## Lane
 *
 * `src/api/**` and `src/agent/**` are both excluded wholesale from the Worker
 * suites step in `.github/workflows/tests.yml`. This file is named
 * `*contract*.test.ts` under `src/agent/__tests__/`, which is the glob the
 * "Policy contract tests" step runs, so it executes there on the `policy_docs`
 * filter (which includes `worker-engine/src/**`). That is also why the
 * admission cases live here rather than beside the module they cover.
 */

import { describe, expect, test } from "bun:test";
import { SOMIC_SCHEDULE_MCP_SERVER } from "@/agent/capabilities/schedule-tool.ts";
import {
  AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD,
  AGENT_MESSAGE_ROUTE_DECISION_FIELD,
  agentMessageRouteDecision,
  parseAgentMessageExecutionContext,
} from "@/agent/message-execution-context.ts";
import { capabilityRow, capabilityRowForExecutionToken } from "@/agent/model-capabilities/catalog.ts";
import { serializeRouteDecision } from "@/agent/model-capabilities/persistence.ts";
import { type RouteFacts, resolveRoute } from "@/agent/model-capabilities/resolve-route.ts";
import { RouteUnavailableError } from "@/agent/model-capabilities/revalidate.ts";
import type {
  AgentProviderId,
  BillingIdentity,
  RouteDecisionV1,
  RuntimeKind,
} from "@/agent/model-capabilities/types.ts";
import {
  acquiredRuntimeRouteFacts,
  providerAuthAvailable,
  runtimeClassFilesystemAuthority,
  runtimeClassTools,
} from "@/agent/route-facts.ts";
import { errorToResponse } from "@/api/middleware/error-handler.ts";
import { admitAgentTurnRoute, type RouteAdmissionProbes } from "@/api/routes/agent-message-route-admission.ts";
import type { PgPool } from "@/db/pool.ts";
import type { QueuedRouteBindingFacts } from "@/queue/queued-route-decision-binding.ts";
import { assertStoredRoutesStillHold } from "@/queue/turn-route-revalidation.ts";

function healthyFacts(provider: AgentProviderId): RouteFacts {
  const runtime: RuntimeKind = provider === "cursor" ? "isolated_sandbox" : "host";
  return {
    providerEnabled: true,
    authAvailable: true,
    runtime,
    filesystemAuthority: runtimeClassFilesystemAuthority(provider, runtime),
    availableTools: runtimeClassTools(provider, runtime),
  };
}

function probes(overrides: Partial<RouteAdmissionProbes> = {}): RouteAdmissionProbes {
  return {
    // No team allowlist: every case in this file predates the control and must
    // keep behaving as it did.
    async readTeamModelAllowlist() {
      return null;
    },
    async resolvePersonalCandidate() {
      return null;
    },
    async isTurnIsolated() {
      return false;
    },
    async isCursorSuppressed() {
      return false;
    },
    async isCursorBudgetExceeded() {
      return false;
    },
    resolveNativeMcpRequirements() {
      return { requiresNativeMediaTools: false };
    },
    async assertCursorTurnAllowed() {},
    async resolveRouteFacts(provider) {
      return healthyFacts(provider);
    },
    ...overrides,
  };
}

function admissionInput(overrides: Record<string, unknown> = {}) {
  return {
    requestedProvider: "claude" as const,
    requestedModel: "claude-fable-5-2",
    reasoningEffort: "high" as const,
    bindingLocked: false,
    // These cases admit a live selection, so they do NOT carry the replay
    // exemption for inherited turns: retired rows such as `claude-fable-5`
    // are replay-only, and a case that granted itself the exemption by
    // default would stop proving what a fresh selection is allowed to name.
    // The retry-shaped case overrides it explicitly.
    allowReplayOnlyModel: false,
    cursorOperationalFallback: false,
    routingEnabled: false,
    cursorEnabled: false,
    cursorRouteInIsolatedRuntimes: false,
    fusionPrompt: null,
    ...overrides,
  };
}

function nativeDecision(model = "claude-fable-5-2"): RouteDecisionV1 {
  const resolution = resolveRoute({ provider: "claude", model, effort: "high", facts: healthyFacts("claude") });
  if (resolution.outcome !== "decided") throw new Error(`expected a decision, got ${resolution.reason}`);
  return resolution;
}

/** A pool that answers only the two reads the revalidation path makes. */
function poolWith(rowsBy: { message?: unknown; execution?: unknown }): PgPool {
  return {
    async query(sql: string) {
      if (sql.includes("FROM agent_messages")) {
        return { rows: rowsBy.message === undefined ? [] : [{ content: rowsBy.message }] };
      }
      return { rows: rowsBy.execution === undefined ? [] : [{ route_decision: rowsBy.execution }] };
    },
  } as unknown as PgPool;
}

function messageContentWith(decision: RouteDecisionV1 | null): Record<string, unknown> {
  return {
    type: "message",
    role: "user",
    text: "hello",
    [AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD]: {
      provider: "claude",
      model: "claude-fable-5-2",
      ...(decision ? { [AGENT_MESSAGE_ROUTE_DECISION_FIELD]: serializeRouteDecision(decision) } : {}),
    },
  };
}

/**
 * The turn the worker claimed, for the identity half of the gate.
 *
 * These cases exercise whether a decision still HOLDS, not whether it belongs
 * to this turn, so they declare the matching session once rather than restating
 * it per call. `queued-route-decision-binding.test.ts` owns the mismatch cases.
 */
const SESSION_FACTS: QueuedRouteBindingFacts = {
  sessionProvider: "claude",
  effectiveModel: null,
};

describe("admission produces one decision, or refuses before anything is queued", () => {
  test("a native chat selection is admitted with a decision describing what the user asked for", async () => {
    const admitted = await admitAgentTurnRoute({ ...admissionInput(), probes: probes() });

    expect(admitted.decision.requested).toEqual({ provider: "claude", model: "claude-fable-5-2", effort: "high" });
    expect(admitted.decision.effective.provider).toBe("claude");
    expect(admitted.decision.effective.effort).toBe("high");
    // The decision is what will be persisted, so it has to survive storage.
    expect(serializeRouteDecision(admitted.decision).version).toBe(2);
  });

  test("an omitted model is decided on the provider default, not left blank", async () => {
    const admitted = await admitAgentTurnRoute({
      ...admissionInput({ requestedModel: undefined, reasoningEffort: undefined }),
      probes: probes(),
    });
    expect(admitted.decision.requested.model).toBe(admitted.effectiveModel ?? "");
    expect(admitted.decision.requested.model.length).toBeGreaterThan(0);
  });

  /**
   * The confinement boundary the issue calls out by name: a Cursor route cannot
   * carry Studio's server-derived filesystem authority on an unconfined host,
   * so it is refused BEFORE the turn is queued rather than at the adapter after
   * a session already exists.
   */
  test("an explicit Cursor selection on an unconfined host is refused, typed, before enqueue", async () => {
    const admission = admitAgentTurnRoute({
      ...admissionInput({
        requestedProvider: "cursor",
        requestedModel: "cursor/gemini-3.1-pro",
        reasoningEffort: undefined,
      }),
      probes: probes({
        async resolveRouteFacts(provider) {
          return { ...healthyFacts(provider), runtime: "host", filesystemAuthority: false, availableTools: [] };
        },
      }),
    });
    await expect(admission).rejects.toBeInstanceOf(RouteUnavailableError);
    await admission.catch((error: RouteUnavailableError) => {
      expect(error.code).toBe("ROUTE_UNAVAILABLE");
      expect(error.requested.model).toBe("cursor/gemini-3.1-pro");
      // A refusal names no route to run instead.
      expect(error).not.toHaveProperty("effective");
    });
  });

  /**
   * The anti-lie invariant, and the reason a retry does not replay its source's
   * decision in this change: a record that names a provider or model the turn
   * did not run on is worse than no record at all. Review found exactly that —
   * a retry matched on the requested tuple alone could copy a Cursor decision
   * onto a natively executed turn — so the retained path is out of scope here
   * and every persisted decision is cut for the route about to execute.
   */
  const executionShapes: ReadonlyArray<[string, Record<string, unknown>]> = [
    ["a plain native turn", {}],
    ["a retry, which locks its binding", { bindingLocked: true }],
    ["a turn with Cursor-first routing switched on", { routingEnabled: true, cursorEnabled: true }],
    ["a retry after a typed Cursor operational failure", { bindingLocked: true, cursorOperationalFallback: true }],
  ];
  for (const [name, overrides] of executionShapes) {
    test(`the decision names the route that actually runs: ${name}`, async () => {
      const admitted = await admitAgentTurnRoute({ ...admissionInput(overrides), probes: probes() });
      expect(admitted.decision.effective.provider).toBe(admitted.provider);
      const executingRow = capabilityRowForExecutionToken(
        admitted.decision.effective.provider,
        admitted.decision.effective.token,
      );
      expect(executingRow?.id).toBe(admitted.effectiveModel ?? "");
    });
  }

  test("a lost provider credential refuses rather than routing somewhere with one", async () => {
    await expect(
      admitAgentTurnRoute({
        ...admissionInput(),
        probes: probes({
          async resolveRouteFacts(provider) {
            return { ...healthyFacts(provider), authAvailable: false };
          },
        }),
      }),
    ).rejects.toThrow(/auth_unavailable/);
  });
});

/**
 * The two moments this contract asks the same credential question at.
 *
 * Admission asks whether the user's own provider account is eligible to take
 * the turn; the worker observes which credential was actually materialized for
 * it. Both build `RouteFacts` through `route-facts.ts` and both take the same
 * named input, so they can disagree about the world but never about the
 * question — and a turn admitted on a personal account must not then be refused
 * by a gate that only knows about Studio's own key.
 */
describe("a personal provider account is authenticated on BOTH sides of the gate", () => {
  const NO_STUDIO_KEY: Record<string, string | undefined> = {};

  test("admission admits a personal turn on a deployment with no Studio key", async () => {
    const admitted = await admitAgentTurnRoute({
      ...admissionInput(),
      probes: probes({
        async resolvePersonalCandidate() {
          return "subscription";
        },
        async resolveRouteFacts(provider, personalCredentialsActive) {
          return {
            ...healthyFacts(provider),
            authAvailable: personalCredentialsActive || providerAuthAvailable(provider, NO_STUDIO_KEY),
          };
        },
      }),
    });
    expect(admitted.billingIdentity).toBe("personal_subscription");
    expect(admitted.decision.requested.model).toBe("claude-fable-5-2");
  });

  /**
   * The same fact, one layer up, and the two records that hang off it.
   *
   * Every retry sets `bindingLocked`, which forecloses Cursor-first ROUTING and
   * nothing else — `agent-worker.ts` still offers a locked retry to personal
   * auth and resolves it onto `user_subscription`. Reading the routing answer as
   * the credential answer did two separate wrongs: it refused every retry of a
   * personally funded turn on a deployment holding no Studio key, and it wrote
   * Studio onto the transcript of a turn Studio never paid for.
   *
   * The two records this case separates are easy to conflate, and conflating
   * them the other way breaks just as badly, so both are asserted here.
   */
  test("a locked retry on a personal account is admitted, and recorded as personally funded", async () => {
    const admitted = await admitAgentTurnRoute({
      ...admissionInput({ bindingLocked: true }),
      probes: probes({
        async resolvePersonalCandidate() {
          return "subscription";
        },
        async resolveRouteFacts(provider, personalCredentialsActive) {
          return {
            ...healthyFacts(provider),
            authAvailable: personalCredentialsActive || providerAuthAvailable(provider, NO_STUDIO_KEY),
          };
        },
      }),
    });
    expect(admitted.decision.requested.model).toBe("claude-fable-5-2");
    // The payer and the route decision are SEPARATE records, and this is the
    // line that proves it.
    //
    // `requirementsFor` in resolve-route.ts sets
    // `billingIdentity: row.billingIdentity` — the catalog's value for the
    // model — and `admitRouteDecision` returns that resolution unmodified. The
    // funding answer `billingIdentityFor` computes never enters
    // `RouteDecisionV1`; it goes to the message execution context, exactly
    // where it went before this PR. `catalog-agreement.ts` therefore compares a
    // catalog value against a catalog value.
    //
    // That separation is load-bearing, and wiring the payer into the contract
    // would look like a fix while breaking every personally funded turn: the
    // decision would store `personal_subscription`, revalidation would recompute
    // the row's `studio_native_key`, and the worker gate would refuse the turn
    // with `billing_unknown` before it reached a provider.
    const catalogPayer = capabilityRow("claude-fable-5-2")?.billingIdentity;
    expect(catalogPayer).toBeDefined();
    expect(admitted.decision.requirements.billingIdentity).toBe(catalogPayer as BillingIdentity);
    expect(admitted.decision.requirements.billingIdentity).not.toBe("personal_subscription");

    // The other record — the transcript's payer — follows the CREDENTIAL, and
    // that is the half the lock must not reach.
    //
    // `personalAuthEligible` in `agent-worker.ts` carries no `bindingLocked`
    // term, so this same turn resolves onto `auth_source: user_subscription`
    // and the user's own account pays for it. Handed the routing answer,
    // `billingIdentityFor` wrote `studio_native_key` on the transcript of a
    // turn Studio's key never paid for, and nothing downstream rewrites it.
    //
    // Correcting it moves no money. `billingIdentity` is transcript provenance
    // — `events.ts` calls it "which account was charged for this turn" and it
    // is projected onto the wire for display — while the charge itself follows
    // `provider_auth_selections.funding_source`, which the worker computes
    // independently. The record now agrees with the charge instead of
    // contradicting it.
    expect(admitted.billingIdentity).toBe("personal_subscription");
    // And the lock still did its one job: routing stayed native, explicitly.
    expect(admitted.executionRoute.reason).toBe("explicit_binding");
  });

  test("a stored decision about another turn is refused, not revalidated", () => {
    // The identity half of the gate, on the DIRECT path.
    //
    // `facts` describes what this runtime can carry; it never says WHICH turn
    // is running. So a structurally perfect decision belonging to a different
    // turn passed every catalog and runtime check and was then stamped on
    // `route_accepted` as the route this turn ran — a false answer on the one
    // record that exists to answer that question. The queued follow-up path
    // binds its decision for the same reason; this is the other durable home.
    const pool = poolWith({ message: messageContentWith(nativeDecision()) });
    const facts = acquiredRuntimeRouteFacts({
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
      personalCredentialsActive: true,
    });

    // Same facts, same decision — only the claimed turn differs.
    return Promise.all([
      expect(
        assertStoredRoutesStillHold(pool, {
          messageId: "m1",
          facts,
          scheduledRunExecutionId: undefined,
          session: { sessionProvider: "cursor", effectiveModel: null },
        }),
        // Named, not generic: the copy for this reason says the saved record
        // does not describe the run, where `provider_unavailable` would tell
        // the designer their provider is switched off.
      ).rejects.toThrow(/route_receipt_mismatch/),
      expect(
        assertStoredRoutesStillHold(pool, {
          messageId: "m1",
          facts,
          scheduledRunExecutionId: undefined,
          session: { sessionProvider: "claude", effectiveModel: "claude-opus-5" },
        }),
      ).rejects.toThrow(/route_receipt_mismatch/),
      // And the matching turn is still admitted, so the guard did not simply
      // close the path.
      expect(
        assertStoredRoutesStillHold(pool, {
          messageId: "m1",
          facts,
          scheduledRunExecutionId: undefined,
          session: { sessionProvider: "claude", effectiveModel: nativeDecision().effective.token },
        }),
      ).resolves.toBe(nativeDecision().routeId),
    ]);
  });

  test("the worker gate then admits that same turn, and refuses it without the personal credential", async () => {
    const gateFacts = (personalCredentialsActive: boolean) =>
      acquiredRuntimeRouteFacts({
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
        env: NO_STUDIO_KEY,
      });
    const pool = poolWith({ message: messageContentWith(nativeDecision()) });

    // The regression: a personally funded turn reaching a worker that holds no
    // Studio credential of its own must still reach provider execution.
    await expect(
      assertStoredRoutesStillHold(pool, {
        messageId: "m1",
        session: SESSION_FACTS,
        facts: gateFacts(true),
        scheduledRunExecutionId: undefined,
      }),
      // Returns the accepted routeId rather than nothing: acceptance is a fact
      // `route_accepted` has to be able to name, and a refusal that throws while
      // an acceptance leaves no trace is what made it unanswerable before.
    ).resolves.toBe(nativeDecision().routeId);

    // And the check is still real: with neither credential the turn stops.
    await expect(
      assertStoredRoutesStillHold(pool, {
        messageId: "m1",
        session: SESSION_FACTS,
        facts: gateFacts(false),
        scheduledRunExecutionId: undefined,
      }),
    ).rejects.toThrow(/auth_unavailable/);
  });
});

describe("a refusal reaches the designer as a refusal, not a crash", () => {
  test("the HTTP boundary answers 503 with prose, never the reason identifier", async () => {
    const refusal = await admitAgentTurnRoute({
      ...admissionInput(),
      probes: probes({
        async resolveRouteFacts(provider) {
          return { ...healthyFacts(provider), authAvailable: false };
        },
      }),
    }).catch((error: unknown) => error);

    const response = errorToResponse(refusal);
    expect(response.status).toBe(503);
    const body = (await response.json()) as { code: string; message: string };
    expect(body.code).toBe("ROUTE_UNAVAILABLE");
    // The copy rule refusal-copy.ts states: no enum identifier reaches the user.
    expect(body.message).not.toContain("auth_unavailable");
    expect(body.message).toContain("sign in");
  });
});

describe("the message carries the decision losslessly", () => {
  test("a decision written into an execution context reads back identical", () => {
    const decision = nativeDecision();
    const parsed = parseAgentMessageExecutionContext(messageContentWith(decision));
    expect(agentMessageRouteDecision(parsed)).toEqual(decision);
    // Round-tripping the context must not reshape the stored decision: the
    // worker's queued follow-up path re-persists exactly what it parsed.
    expect(parsed?.[AGENT_MESSAGE_ROUTE_DECISION_FIELD]).toEqual(serializeRouteDecision(decision));
  });

  test("a context with no decision is absent, never empty", () => {
    expect(agentMessageRouteDecision(parseAgentMessageExecutionContext(messageContentWith(null)))).toBeNull();
    expect(agentMessageRouteDecision(undefined)).toBeNull();
  });

  test("a corrupted decision fails closed rather than reading as 'none recorded'", () => {
    const corrupted = messageContentWith(nativeDecision());
    const context = corrupted[AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD] as Record<string, unknown>;
    const stored = context[AGENT_MESSAGE_ROUTE_DECISION_FIELD] as Record<string, unknown>;
    context[AGENT_MESSAGE_ROUTE_DECISION_FIELD] = { ...stored, equivalence: "not-an-equivalence" };
    expect(() => parseAgentMessageExecutionContext(corrupted)).toThrow();
  });
});

describe("a follow-up queued behind a running turn keeps its decision", () => {
  /**
   * A message sent while a turn is streaming is NOT persisted at admission —
   * it is queued and written later by `persistQueuedUserMessage`. The decision
   * resolved at admission therefore has to travel on the queue payload, or the
   * delayed write lands a message with no decision: no durable record of the
   * route, and nothing for the worker to refuse a stale route against. That is
   * the whole promise of "the decision on the message before enqueue", and the
   * busy path is exactly where it is easiest to lose.
   */
  test("the queued payload carries the decision the delayed write persists", () => {
    const decision = nativeDecision();
    const queued = serializeRouteDecision(decision);

    // What `persistQueuedUserMessage` reconstructs from the payload.
    const parsed = parseAgentMessageExecutionContext({
      [AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD]: {
        provider: "claude",
        acceptedResponseQueued: true,
        [AGENT_MESSAGE_ROUTE_DECISION_FIELD]: queued,
      },
    });

    expect(agentMessageRouteDecision(parsed)).toEqual(decision);
  });

  test("a queued follow-up whose facts changed before execution is refused, not run", async () => {
    // The runtime that came up cannot carry filesystem authority, so the
    // decision the queued message was admitted under no longer holds.
    const pool = poolWith({ message: messageContentWith(nativeDecision()) });
    await expect(
      assertStoredRoutesStillHold(pool, {
        messageId: "m1",
        session: SESSION_FACTS,
        facts: { ...healthyFacts("claude"), filesystemAuthority: false },
        scheduledRunExecutionId: undefined,
      }),
    ).rejects.toThrow();
  });

  test("a queued follow-up that lost its decision is indistinguishable from one that never had it", () => {
    // Guards the regression directly: drop the field on the queue payload and
    // the delayed write produces a message the worker will happily execute
    // without ever revalidating a route.
    const parsed = parseAgentMessageExecutionContext({
      [AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD]: { provider: "claude", acceptedResponseQueued: true },
    });

    expect(agentMessageRouteDecision(parsed)).toBeNull();
  });
});

describe("the worker refuses a turn the acquired runtime cannot honour", () => {
  const facts = healthyFacts("claude");

  test("admits when the runtime still meets the decision the message carries", async () => {
    const pool = poolWith({ message: messageContentWith(nativeDecision()) });
    await expect(
      assertStoredRoutesStillHold(pool, {
        messageId: "m1",
        facts,
        scheduledRunExecutionId: undefined,
        session: SESSION_FACTS,
      }),
    ).resolves.toBe(nativeDecision().routeId);
  });

  test("refuses when the acquired runtime is not carrying a filesystem policy", async () => {
    const pool = poolWith({ message: messageContentWith(nativeDecision()) });
    await expect(
      assertStoredRoutesStillHold(pool, {
        messageId: "m1",
        session: SESSION_FACTS,
        facts: { ...facts, filesystemAuthority: false },
        scheduledRunExecutionId: undefined,
      }),
    ).rejects.toThrow(/filesystem_confinement_unavailable/);
  });

  test("refuses when the acquired runtime delivered fewer tools than the decision needs", async () => {
    const pool = poolWith({ message: messageContentWith(nativeDecision()) });
    await expect(
      assertStoredRoutesStillHold(pool, {
        messageId: "m1",
        session: SESSION_FACTS,
        facts: { ...facts, availableTools: ["workspace_files"] },
        scheduledRunExecutionId: undefined,
      }),
    ).rejects.toThrow(/mcp_tool_missing/);
  });

  test("a message written before the decision was durable runs exactly as it did then", async () => {
    const pool = poolWith({ message: messageContentWith(null) });
    await expect(
      assertStoredRoutesStillHold(pool, {
        messageId: "m1",
        session: SESSION_FACTS,
        facts: { ...facts, filesystemAuthority: false },
        scheduledRunExecutionId: undefined,
      }),
      // No stored decision, so there is no route to name — null, not a throw.
    ).resolves.toBeNull();
  });

  test("a scheduled fire still checks its own frozen snapshot as well as the message", async () => {
    const pool = poolWith({
      message: messageContentWith(null),
      execution: serializeRouteDecision(nativeDecision()),
    });
    await expect(
      assertStoredRoutesStillHold(pool, {
        messageId: "m1",
        session: SESSION_FACTS,
        facts: { ...facts, availableTools: [] },
        scheduledRunExecutionId: "e1",
      }),
    ).rejects.toThrow(/mcp_tool_missing/);
  });
});
