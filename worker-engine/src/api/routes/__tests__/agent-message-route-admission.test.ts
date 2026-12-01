/**
 * `admitAgentTurnRoute` is the one pre-enqueue gate for POST /agent/message.
 * Its probes are caller-injected precisely so every branch can be driven
 * without a database, and until now the only coverage was indirect, through
 * the DB-backed handler suite — which cannot prove the ORDER the probes run
 * in, and order is the whole point: a pair the model cannot run must be
 * refused before anything is looked up, reserved, or charged.
 *
 * The route REASON is deliberately not asserted here. This module's contract is
 * which provider and model come out and what it cost to find out; the reason
 * vocabulary belongs to `cursor/routing.ts` and is pinned by its own suite, so
 * refining a reason there must not churn this file.
 */

import { describe, expect, test } from "bun:test";
import type { RouteFacts } from "@/agent/model-capabilities/resolve-route.ts";
import { parseTeamModelAllowlist } from "@/agent/model-capabilities/team-model-allowlist.ts";
import type { AgentProviderId, RuntimeKind } from "@/agent/model-capabilities/types.ts";
import { runtimeClassFilesystemAuthority, runtimeClassTools } from "@/agent/route-facts.ts";
import {
  admitAgentTurnRoute,
  billingIdentityFor,
  type RouteAdmissionProbes,
} from "@/api/routes/agent-message-route-admission.ts";

/**
 * A healthy runtime for the provider being admitted.
 *
 * Derived through `route-facts.ts` rather than written out, because the answer
 * is provider-dependent and the difference is load-bearing: a Cursor route
 * cannot carry Studio filesystem authority on an unconfined host, so a fixture
 * that asserted a flat "everything is fine" would prove admission works in a
 * state the real builder never produces.
 */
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

/** Records which probes ran, so "refused before any probe" is testable. */
function probes(overrides: Partial<RouteAdmissionProbes> = {}): {
  probes: RouteAdmissionProbes;
  called: string[];
} {
  const called: string[] = [];
  const base: RouteAdmissionProbes = {
    // No team allowlist by default: this file's cases predate the control, and
    // the order assertions below would otherwise all shift.
    async readTeamModelAllowlist() {
      called.push("readTeamModelAllowlist");
      return null;
    },
    async resolvePersonalCandidate() {
      called.push("resolvePersonalCandidate");
      return null;
    },
    async isTurnIsolated() {
      called.push("isTurnIsolated");
      return false;
    },
    async isCursorSuppressed() {
      called.push("isCursorSuppressed");
      return false;
    },
    async isCursorBudgetExceeded() {
      called.push("isCursorBudgetExceeded");
      return false;
    },
    resolveNativeMcpRequirements() {
      called.push("resolveNativeMcpRequirements");
      return { requiresNativeMediaTools: false };
    },
    async assertCursorTurnAllowed() {
      called.push("assertCursorTurnAllowed");
    },
    async resolveRouteFacts(provider) {
      called.push("resolveRouteFacts");
      return healthyFacts(provider);
    },
    ...overrides,
  };
  return { probes: base, called };
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    requestedProvider: "claude" as const,
    requestedModel: "claude-sonnet-5-5",
    reasoningEffort: undefined,
    bindingLocked: false,
    allowReplayOnlyModel: false,
    cursorOperationalFallback: false,
    routingEnabled: false,
    cursorEnabled: false,
    cursorRouteInIsolatedRuntimes: false,
    fusionPrompt: null,
    ...overrides,
  };
}

describe("admitAgentTurnRoute", () => {
  test("admits a supported native selection and reports the effective route", async () => {
    const p = probes();
    const admitted = await admitAgentTurnRoute({ ...input({ reasoningEffort: "high" }), probes: p.probes });

    expect(admitted.provider).toBe("claude");
    expect(admitted.effectiveModel).toBe("claude-sonnet-5-5");
    expect(admitted.executionRoute.requestedProvider).toBe("claude");
  });

  test("refuses a fresh pick of a replay-only model with no successor before ANY probe runs", async () => {
    const p = probes();
    await expect(
      admitAgentTurnRoute({
        ...input({ requestedModel: "claude-sonnet-4-6", bindingLocked: true, allowReplayOnlyModel: false }),
        probes: p.probes,
      }),
    ).rejects.toThrow("model is not selectable for new turns");
    expect(p.called).toEqual([]);
  });

  test("a stale or stored pick of a retired model is admitted and runs as its successor", async () => {
    for (const allowReplayOnlyModel of [false, true]) {
      const admitted = await admitAgentTurnRoute({
        ...input({ requestedModel: "claude-fable-5", allowReplayOnlyModel }),
        probes: probes().probes,
      });
      expect(admitted.effectiveModel).toBe("claude-fable-5-2");
    }
  });

  test("a team that allowed only the retired model is admitted to the successor it now runs", async () => {
    // Read the way the real reader stores it: the parsed list already admits the successor.
    const p = probes({ readTeamModelAllowlist: async () => parseTeamModelAllowlist(["claude-fable-5"]) });
    const admitted = await admitAgentTurnRoute({ ...input({ requestedModel: "claude-fable-5" }), probes: p.probes });
    expect(admitted.effectiveModel).toBe("claude-fable-5-2");
  });

  test("refuses a model the team's owner has not allowed", async () => {
    const p = probes({ readTeamModelAllowlist: async () => ["claude-sonnet-5-5"] });
    await expect(
      admitAgentTurnRoute({ ...input({ requestedModel: "claude-opus-5-5" }), probes: p.probes }),
    ).rejects.toThrow("This model is not one your team allows. Your team's owner permits: claude-sonnet-5-5.");
  });

  test("checks the allowlist BEFORE any credential, isolation or spend probe", async () => {
    // Position is the point: a turn the team does not permit must not cost a
    // personal-credential lookup, an isolation probe or a spend query first.
    // The override records itself, because replacing the base probe would
    // otherwise silently remove the only thing writing to `called`.
    const p = probes();
    p.probes.readTeamModelAllowlist = async () => {
      p.called.push("readTeamModelAllowlist");
      return ["claude-sonnet-5-5"];
    };

    await expect(
      admitAgentTurnRoute({ ...input({ requestedModel: "claude-opus-5-5" }), probes: p.probes }),
    ).rejects.toThrow(/not one your team allows/);

    expect(p.called).toEqual(["readTeamModelAllowlist"]);
  });

  test("a turn that names no model is judged on the provider default, not waved through", async () => {
    // Otherwise the allowlist is bypassed by simply omitting the field: the
    // turn would then run `DEFAULT_MODEL_BY_PROVIDER.claude` unchecked.
    const p = probes({ readTeamModelAllowlist: async () => ["claude-haiku-5-5"] });
    await expect(admitAgentTurnRoute({ ...input({ requestedModel: undefined }), probes: p.probes })).rejects.toThrow(
      /not one your team allows/,
    );
  });

  test("a permitted default is admitted when the turn names no model", async () => {
    const p = probes({ readTeamModelAllowlist: async () => ["claude-sonnet-5-5"] });
    const admitted = await admitAgentTurnRoute({ ...input({ requestedModel: undefined }), probes: p.probes });

    expect(admitted.effectiveModel).toBe("claude-sonnet-5-5");
  });

  test("a locked binding does not exempt a retry from today's allowlist", async () => {
    // A retry spends money now, at today's prices. Exempting it would leave a
    // permanent bypass: run one expensive turn before the allowlist lands,
    // then retry it forever.
    const p = probes({ readTeamModelAllowlist: async () => ["claude-sonnet-5-5"] });
    await expect(
      admitAgentTurnRoute({
        ...input({ requestedModel: "claude-opus-5-5", bindingLocked: true }),
        probes: p.probes,
      }),
    ).rejects.toThrow(/not one your team allows/);
  });

  test("a team with no allowlist admits everything, exactly as before", async () => {
    const p = probes({ readTeamModelAllowlist: async () => null });
    const admitted = await admitAgentTurnRoute({
      ...input({ requestedModel: "claude-opus-5-5" }),
      probes: p.probes,
    });

    expect(admitted.effectiveModel).toBe("claude-opus-5-5");
  });

  test("keeps executable replay-only model ids admissible for an inherited historical turn", async () => {
    const p = probes();
    const admitted = await admitAgentTurnRoute({
      ...input({ requestedModel: "claude-opus-4-8[1m]", bindingLocked: true, allowReplayOnlyModel: true }),
      probes: p.probes,
    });
    expect(admitted.effectiveModel).toBe("claude-opus-4-8[1m]");
  });

  test("never assumes a payer for a model the catalog does not declare", async () => {
    // The payer used to coalesce to `studio_native_key`, so a model reaching
    // dispatch without a catalog row silently recorded Studio as charged for
    // it — an invented fact, and the one state `billing_unknown` was reserved
    // for. Every supported model has a row today, so the guard is driven
    // directly rather than through a model that cannot currently exist.
    expect(billingIdentityFor("claude", "a-model-with-no-catalog-row", false)).toBeNull();

    // The three answers it CAN establish are unchanged.
    expect(billingIdentityFor("claude", "claude-sonnet-5-5", true)).toBe("personal_subscription");
    expect(billingIdentityFor("cursor", "cursor/claude-fable-5-high", false)).toBe("cursor_team");
    expect(billingIdentityFor("claude", "claude-sonnet-5-5", false)).toBe("studio_native_key");
    // An absent effective model still runs under Studio's own key, as the turn does.
    expect(billingIdentityFor("claude", undefined, false)).toBe("studio_native_key");
  });

  test("refuses an effort a no-tier model cannot express before ANY probe runs", async () => {
    // Gemini 3.1 Pro exposes no Studio reasoning axis at all, so a supplied
    // effort is rejected rather than dropped. The refusal has to land before
    // the personal-credential lookup, the isolation probe and the spend query:
    // a request that can never run must not cost a database round-trip.
    const p = probes();
    await expect(
      admitAgentTurnRoute({
        ...input({ requestedProvider: "cursor", requestedModel: "cursor/gemini-3.1-pro", reasoningEffort: "high" }),
        probes: p.probes,
      }),
    ).rejects.toThrow(/reasoning_effort/);
    expect(p.called).toEqual([]);
  });

  test("refuses a tier a fixed-policy model does not run, before ANY probe runs", async () => {
    // Kimi K3 is pinned to xhigh. Accepting "high" here is precisely how a
    // pinned tier gets silently downgraded onto a lower one further down.
    const p = probes();
    await expect(
      admitAgentTurnRoute({
        ...input({ requestedProvider: "opencode", requestedModel: "moonshotai/kimi-k3", reasoningEffort: "high" }),
        probes: p.probes,
      }),
    ).rejects.toThrow(/reasoning_effort/);
    expect(p.called).toEqual([]);
  });

  test("refuses a tier that contradicts the one a Cursor token encodes", async () => {
    const p = probes();
    await expect(
      admitAgentTurnRoute({
        ...input({
          requestedProvider: "cursor",
          requestedModel: "cursor/claude-fable-5-high",
          reasoningEffort: "low",
        }),
        probes: p.probes,
      }),
    ).rejects.toThrow(/reasoning_effort/);
    expect(p.called).toEqual([]);
  });

  test("refuses a model the provider does not serve before ANY probe runs", async () => {
    const p = probes();
    await expect(
      admitAgentTurnRoute({ ...input({ requestedModel: "gpt-5.6-terra" }), probes: p.probes }),
    ).rejects.toThrow();
    expect(p.called).toEqual([]);
  });

  test("a locked binding still asks about personal credentials, and still routes natively", async () => {
    // It used to skip the probe, on the reasoning that a locked binding makes
    // the answer inconsequential. That was true while the answer was only a
    // ROUTING input. It is not true now that it is also the credential fact a
    // route decision is judged against: `agent-worker.ts` still offers a retry
    // to personal auth, so skipping the question refused every retry of a
    // personally funded turn on a deployment with no Studio key.
    const p = probes();
    p.probes.resolvePersonalCandidate = async () => {
      p.called.push("resolvePersonalCandidate");
      return "subscription";
    };
    const admitted = await admitAgentTurnRoute({ ...input({ bindingLocked: true }), probes: p.probes });

    expect(p.called).toContain("resolvePersonalCandidate");
    // The routing half is unchanged: a locked binding keeps its recorded route.
    expect(admitted.provider).toBe("claude");
    // The payer half follows the credential, not the lock. The worker resolves
    // this retry onto the user's own account, so recording Studio would put a
    // payer on the transcript nobody was ever charged as.
    expect(admitted.billingIdentity).toBe("personal_subscription");
  });

  test("a personal subscription keeps the turn native and never probes Cursor spend", async () => {
    const p = probes({
      async resolvePersonalCandidate() {
        return "subscription";
      },
    });
    const admitted = await admitAgentTurnRoute({
      ...input({ routingEnabled: true, cursorEnabled: true }),
      probes: p.probes,
    });

    expect(admitted.provider).toBe("claude");
    expect(p.called).not.toContain("isCursorBudgetExceeded");
  });

  test("an isolated runtime suppresses Cursor rather than routing into it", async () => {
    const p = probes({
      async isTurnIsolated() {
        return true;
      },
    });
    const admitted = await admitAgentTurnRoute({
      ...input({ routingEnabled: true, cursorEnabled: true }),
      probes: p.probes,
    });

    expect(admitted.provider).toBe("claude");
    expect(admitted.effectiveModel).toBe("claude-sonnet-5-5");
  });

  test("an inventory-only Cursor candidate leaves the native selection untouched", async () => {
    // The evidence gate is the product claim of #1797: a candidate that is only
    // advertised, never proven, must not stand in for the model the user picked
    // — and a turn that stays native must not be charged as a Cursor turn.
    const p = probes();
    const admitted = await admitAgentTurnRoute({
      ...input({ routingEnabled: true, cursorEnabled: true, cursorRouteInIsolatedRuntimes: true }),
      probes: p.probes,
    });

    expect(admitted.provider).toBe("claude");
    expect(admitted.effectiveModel).toBe("claude-sonnet-5-5");
    expect(p.called).not.toContain("assertCursorTurnAllowed");
  });

  test("a Studio-funded native turn is charged to Studio's own key", async () => {
    const p = probes();
    const admitted = await admitAgentTurnRoute({ ...input(), probes: p.probes });
    expect(admitted.billingIdentity).toBe("studio_native_key");
  });

  test("a personal subscription is the payer whatever the model is", async () => {
    // The catalog says `studio_native_key` for this model. Reading the payer
    // back off the model id would therefore report Studio for a turn the user
    // paid for themselves — which is why the payer is decided here, not later.
    const p = probes({
      async resolvePersonalCandidate() {
        return "subscription";
      },
    });
    const admitted = await admitAgentTurnRoute({
      ...input({ routingEnabled: true, cursorEnabled: true }),
      probes: p.probes,
    });
    expect(admitted.provider).toBe("claude");
    expect(admitted.billingIdentity).toBe("personal_subscription");
  });

  test("an explicit Cursor selection is charged to the Cursor team plan", async () => {
    const p = probes();
    const admitted = await admitAgentTurnRoute({
      ...input({
        requestedProvider: "cursor",
        requestedModel: "cursor/claude-fable-5-high",
        reasoningEffort: "high",
        bindingLocked: true,
      }),
      probes: p.probes,
    });
    expect(admitted.provider).toBe("cursor");
    expect(admitted.billingIdentity).toBe("cursor_team");
  });
});
