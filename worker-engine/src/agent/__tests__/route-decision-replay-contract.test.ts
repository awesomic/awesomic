/**
 * The replay contract for a persisted routing decision.
 *
 * #1797: "At initial dispatch, scheduled trigger, retry, and continuation,
 * retain the requested/effective tuple and revalidate only dynamic facts …
 * Never resolve a replacement route during retry/resume. If revalidation
 * fails, return typed unavailable before provider execution."
 *
 * Eight of the sixteen leaf fields a decision persists were write-only:
 * serialized by `persistence.ts`, parsed back by it, and read by nothing. So a
 * schedule whose stored decision disagreed with the catalog about the token it
 * would send, the tier that token runs, its harness, its context window, its
 * resume behaviour, whether the selection was pinned, or how faithfully it
 * reproduced the request STILL FIRED — replay re-ran `requested.model` and
 * re-checked only provider enablement, auth, runtime, tools and evidence.
 *
 * These cases pin the opposite: each of those fields, disagreeing with the
 * catalog as it stands now, refuses with a typed reason before anything reaches
 * a provider. Every fixture goes through the real serializer and parser first,
 * so what is being checked is what is actually stored — not an in-memory object
 * a database round trip would have reshaped.
 *
 * ## Lane
 *
 * `src/agent/**` is excluded wholesale from the Worker suites step in
 * `.github/workflows/tests.yml` (fixed `/tmp` roots on the shared runner). This
 * file is named `*contract*.test.ts` under `src/agent/__tests__/`, which is what
 * the "Policy contract tests" step globs, so it runs there — on the
 * `policy_docs` filter, which includes `worker-engine/src/**`.
 */

import { describe, expect, test } from "bun:test";
import { capabilityRow, effectiveEffortFor } from "@/agent/model-capabilities/catalog.ts";
import { alternativeClaim, EVIDENCE_REVISION, evidenceStateFor } from "@/agent/model-capabilities/evidence.ts";
import { parseStoredRouteDecision, serializeRouteDecision } from "@/agent/model-capabilities/persistence.ts";
import { type RouteFacts, resolveRoute } from "@/agent/model-capabilities/resolve-route.ts";
import { revalidateRouteDecision } from "@/agent/model-capabilities/revalidate.ts";
import type { RouteDecisionV1, RouteRefusalReason } from "@/agent/model-capabilities/types.ts";

const FACTS: RouteFacts = {
  providerEnabled: true,
  authAvailable: true,
  runtime: "host",
  filesystemAuthority: true,
  availableTools: ["workspace_files", "browser_mcp", "studio_docs_mcp", "media_mcp", "quality_mcp", "schedule_mcp"],
};

function resolved(model: string, effort: RouteDecisionV1["requested"]["effort"]): RouteDecisionV1 {
  const provider = model.startsWith("moonshotai/") ? "opencode" : "claude";
  const result = resolveRoute({ provider, model, effort, facts: FACTS });
  if (result.outcome !== "decided") throw new Error(`expected a decision, got ${result.reason}`);
  return result;
}

/**
 * Persist a decision, alter it the way a moved catalog would leave it, and read
 * it back through the real parser.
 *
 * The round trip is the point. These fields were dead precisely because they
 * survived storage and then went unread, so a test that skipped storage would
 * be checking a different object than the one a schedule actually replays.
 */
function storedWithDrift(base: RouteDecisionV1, drift: Partial<RouteDecisionV1>): RouteDecisionV1 {
  const stored = serializeRouteDecision({ ...base, ...drift });
  const readBack = parseStoredRouteDecision(JSON.parse(JSON.stringify(stored)) as unknown);
  if (!readBack) throw new Error("expected a stored decision");
  return readBack;
}

function refusalFor(decision: RouteDecisionV1, facts: RouteFacts = FACTS): RouteRefusalReason | "admitted" {
  const result = revalidateRouteDecision(decision, facts);
  return result.outcome === "admitted" ? "admitted" : result.reason;
}

describe("a stored decision that still agrees with the catalog", () => {
  test("replays unchanged", () => {
    const decision = resolved("claude-fable-5", "high");
    const result = revalidateRouteDecision(decision, FACTS);
    expect(result.outcome).toBe("admitted");
    expect(result.outcome === "admitted" && result.decision).toEqual(decision);
  });

  /**
   * Scoped invalidation, which the issue requires by name: "Inventory change
   * invalidates affected alternatives only." Agreement is judged against the
   * decision's OWN rows, so an edit elsewhere in the catalog leaves this
   * decision admissible.
   */
  test("replays after an unrelated catalog edit, because only its own rows are compared", () => {
    expect(refusalFor(storedWithDrift(resolved("claude-fable-5", "high"), {}))).toBe("admitted");
  });
});

describe("a stored decision that disagrees with the catalog is refused, not fired", () => {
  const base = () => resolved("claude-fable-5", "high");

  test("effective.token — the token it would send is no longer a row", () => {
    const decision = storedWithDrift(base(), {
      effective: { provider: "claude", token: "retired", effort: "high" },
    });
    expect(decision.effective.token).toBe("retired");
    expect(refusalFor(decision)).toBe("model_unavailable");
  });

  test("effective.token — it names a real row, but not the one that was selected", () => {
    const decision = storedWithDrift(base(), {
      effective: { provider: "claude", token: "claude-opus-5", effort: "high" },
    });
    expect(refusalFor(decision)).toBe("model_unavailable");
  });

  test("effective.effort — the tier it recorded is not the tier that pair runs", () => {
    const decision = storedWithDrift(base(), {
      effective: { provider: "claude", token: "claude-fable-5", effort: "low" },
    });
    expect(decision.effective.effort).toBe("low");
    expect(refusalFor(decision)).toBe("unsupported_effort");
  });

  test("equivalence — it claims a fixed policy the row does not have", () => {
    const decision = storedWithDrift(base(), { equivalence: "fixed_policy" });
    expect(refusalFor(decision)).toBe("no_exact_equivalent");
  });

  test("equivalence — a fixed-policy row that claims a plain exact match", () => {
    const kimi = resolved("moonshotai/kimi-k3", null);
    expect(kimi.equivalence).toBe("fixed_policy");
    expect(kimi.effective.effort).toBe("xhigh");
    expect(refusalFor(storedWithDrift(kimi, { equivalence: "exact" }))).toBe("no_exact_equivalent");
  });

  test("selectionKind — it claims a pinned model where the row now picks its own", () => {
    const decision = storedWithDrift(base(), { selectionKind: "optimization" });
    expect(decision.selectionKind).toBe("optimization");
    expect(refusalFor(decision)).toBe("no_exact_equivalent");
  });

  test("requirements.harness — same model, different agent around it, is a different product", () => {
    const decision = storedWithDrift(base(), {
      requirements: { ...base().requirements, harness: "codex_cli" },
    });
    expect(decision.requirements.harness).toBe("codex_cli");
    expect(refusalFor(decision)).toBe("no_exact_equivalent");
  });

  test("requirements.resume — a follow-up turn can no longer continue the same thread", () => {
    const decision = storedWithDrift(base(), {
      requirements: { ...base().requirements, resume: "fresh_fallback" },
    });
    expect(decision.requirements.resume).toBe("fresh_fallback");
    expect(refusalFor(decision)).toBe("no_exact_equivalent");
  });

  test("requirements.contextTokens — the window it was admitted with is not the one on offer", () => {
    const decision = storedWithDrift(base(), {
      requirements: { ...base().requirements, contextTokens: 200_000 },
    });
    expect(decision.requirements.contextTokens).toBe(200_000);
    expect(refusalFor(decision)).toBe("context_unknown");
  });

  /**
   * Not a catalog fact — a fact about the decision itself. `resolveRoute`
   * refuses outright when the facts do not carry Studio's server-derived
   * filesystem authority, so every decision this system produces records
   * `true`. One that does not came from somewhere else, and admitting it would
   * be the unconfined fallback the contract forbids.
   */
  test("requirements.filesystemAuthority — a decision that states it runs unconfined", () => {
    const decision = storedWithDrift(base(), {
      requirements: { ...base().requirements, filesystemAuthority: false },
    });
    expect(decision.requirements.filesystemAuthority).toBe(false);
    expect(refusalFor(decision)).toBe("filesystem_confinement_unavailable");
    // Still refused when the runtime IS carrying a policy: the decision's own
    // claim is the thing that fails, so a healthy runtime cannot rescue it.
    expect(refusalFor(decision, { ...FACTS, filesystemAuthority: true })).toBe("filesystem_confinement_unavailable");
  });
});

describe("a refusal never becomes a substitution", () => {
  test("the unavailable result carries the requested tuple and no effective selection", () => {
    const decision = storedWithDrift(resolved("claude-fable-5", "high"), {
      requirements: { ...resolved("claude-fable-5", "high").requirements, contextTokens: 1 },
    });
    const result = revalidateRouteDecision(decision, FACTS);
    if (result.outcome !== "unavailable") throw new Error("expected unavailable");
    expect(result.requested).toEqual(decision.requested);
    expect(result.routeId).toBe(decision.routeId);
    expect(result).not.toHaveProperty("effective");
    expect(result).not.toHaveProperty("decision");
  });
});

describe("no stored decision can skip the comparisons", () => {
  /**
   * The regression for a hole this file's first draft shipped. A stored decision
   * used to be waved through whenever it claimed the current catalog revision —
   * which proves the rows did not move, never that the JSONB came from them. A
   * structurally valid mutation kept that revision and was admitted without a
   * single field being compared. The field is retired and the comparisons run
   * every time.
   */
  const base = () => resolved("claude-fable-5", "high");
  const mutations: ReadonlyArray<[string, Partial<RouteDecisionV1>]> = [
    ["an emptied tool set", { requirements: { ...base().requirements, tools: [] } }],
    ["a different effective token", { effective: { provider: "claude", token: "claude-opus-5", effort: "high" } }],
    ["a swapped harness", { requirements: { ...base().requirements, harness: "codex_cli" } }],
  ];
  for (const [name, drift] of mutations) {
    test(`a structurally valid stored decision with ${name} is refused`, () => {
      expect(refusalFor(storedWithDrift(base(), drift))).not.toBe("admitted");
    });
  }
});

/**
 * Two policies a stored decision could outlive, because replay only ever
 * compared the decision against the row it NAMES — never against the rule the
 * catalog applies to that row today.
 */
describe("a stored decision cannot outlive the catalog's current policy", () => {
  const CURSOR_FACTS: RouteFacts = {
    ...FACTS,
    runtime: "isolated_sandbox",
    availableTools: ["workspace_files", "browser_mcp", "studio_docs_mcp"],
  };

  /**
   * A transparent route rests on a claim about ONE pair. Every comparison after
   * `rowsFor` is a property of the effective row alone, so a decision naming a
   * Claude model could carry any other current Cursor token sharing the tier,
   * harness, tools, window and payer — and run a different model. `resolveRoute`
   * never admitted that pair: it requires the claim to name the requested row
   * and to be `exact_proven`. Replay now asks both.
   *
   * The fixture is hand-built because `resolveRoute` cannot produce it — no
   * pair is `exact_proven` today — which is the point: the only way such a
   * decision reaches the gate is from storage, and storage is what this checks.
   */
  function substitutedDecision(nativeId: string, alternativeId: string): RouteDecisionV1 {
    const native = capabilityRow(nativeId);
    const alternative = capabilityRow(alternativeId);
    if (!native || !alternative) throw new Error("fixture rows missing");
    return {
      outcome: "decided",
      routeId: "fixture",
      requested: { provider: native.provider, model: native.id, effort: "high" },
      effective: {
        provider: alternative.provider,
        token: alternative.token,
        effort: effectiveEffortFor(alternative, null),
      },
      equivalence: "exact",
      selectionKind: alternative.selectionKind,
      reason: "exact_equivalent",
      evidenceRevision: EVIDENCE_REVISION,
      requirements: {
        runtime: "isolated_sandbox",
        harness: alternative.harness,
        filesystemAuthority: true,
        tools: alternative.tools,
        contextTokens: alternative.contextTokens as number,
        billingIdentity: alternative.billingIdentity,
        resume: alternative.resume,
      },
    };
  }

  test("a substituted route whose pair was never proven is refused", () => {
    // The honest pair, and still inadmissible: `evidenceStateFor` grades every
    // claim `inventory_only` today, so nothing has proven this token IS that
    // model. Every other field agrees with the row, which is exactly why the
    // gate used to admit it.
    const decision = substitutedDecision("claude-fable-5", "cursor/claude-fable-5-high");
    expect(evidenceStateFor(alternativeClaim("cursor/claude-fable-5-high"))).not.toBe("exact_proven");
    expect(refusalFor(decision, CURSOR_FACTS)).toBe("no_exact_equivalent");
  });

  test("a substituted route carrying a token claimed for a DIFFERENT model is refused", () => {
    // The swap the comparison could not see: this token's claim names
    // `claude-opus-5`, not the `claude-fable-5` the decision requests.
    const claim = alternativeClaim("cursor/claude-opus-5-high");
    expect(claim?.nativeId).toBe("claude-opus-5");
    const decision = substitutedDecision("claude-fable-5", "cursor/claude-opus-5-high");
    expect(refusalFor(decision, CURSOR_FACTS)).toBe("no_exact_equivalent");
  });

  test("a row that has since become isolation-only refuses a decision admitted on a host", () => {
    // `revalidateRouteDecision` compares the STORED runtime against the acquired
    // one, which is the right question about the decision and cannot see a row
    // that has since become `requiresIsolatedRuntime`. Without the catalog half,
    // a host decision stored before that edit replays forever — running
    // unisolated a route the catalog now says cannot be.
    const cursor = resolveRoute({
      provider: "cursor",
      model: "cursor/claude-fable-5-high",
      effort: null,
      facts: CURSOR_FACTS,
    });
    if (cursor.outcome !== "decided") throw new Error(`expected a decision, got ${cursor.reason}`);
    expect(capabilityRow("cursor/claude-fable-5-high")?.requiresIsolatedRuntime).toBe(true);

    const onHost = storedWithDrift(cursor, {
      requirements: { ...cursor.requirements, runtime: "host" },
    });
    expect(onHost.requirements.runtime).toBe("host");
    // Refused even against a healthy isolated runtime: the decision's own
    // recorded runtime is what the catalog now contradicts.
    expect(refusalFor(onHost, CURSOR_FACTS)).toBe("runtime_capability_missing");
  });
});

describe("a version 1 row still replays", () => {
  /**
   * Version 2 retired `catalog_revision`, and rows written before it exist on
   * `scheduled_runs` and `scheduled_run_executions`. They are read by naming the
   * retired key, not by tolerating unknown ones: any other unexpected key still
   * fails closed, at either version.
   */
  test("the retired key is dropped by name, and nothing else is", () => {
    const decision = resolved("claude-fable-5", "high");
    const current = serializeRouteDecision(decision) as unknown as Record<string, unknown>;
    const legacy = { ...current, version: 1, catalog_revision: "2026-01-01+000000000000" };

    const readBack = parseStoredRouteDecision(legacy);
    expect(readBack).toEqual(decision);
    expect(refusalFor(readBack as RouteDecisionV1)).toBe("admitted");

    expect(() => parseStoredRouteDecision({ ...current, some_future_key: 1 })).toThrow();
    expect(() => parseStoredRouteDecision({ ...legacy, some_future_key: 1 })).toThrow();
  });
});
