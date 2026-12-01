/**
 * The evidence branch of `RouteRefusalReason` had three members no code could
 * ever produce — `inventory_stale`, `evidence_expired`, `billing_unknown` —
 * because every shortfall collapsed onto `no_exact_equivalent` and the payer
 * coalesced to Studio's key. A closed vocabulary whose members cannot occur is
 * decoration, so these pin the exact conditions that produce each one.
 */

import { describe, expect, test } from "bun:test";
import { type AlternativeClaim, EVIDENCE_REVISION, evidenceRefusal, PINNED_CURSOR_INVENTORY } from "../evidence.ts";
import { type RouteFacts, resolveRoute } from "../resolve-route.ts";
import { revalidateRouteDecision } from "../revalidate.ts";
import type { RouteDecisionV1 } from "../types.ts";

const ALL_KINDS = ["authenticated_inventory", "first_party_semantics", "adapter_argv", "capability_parity"] as const;

function claim(digest: string | undefined, kinds: readonly string[] = ALL_KINDS): AlternativeClaim {
  return {
    alternativeId: "cursor/claude-fable-5-high",
    nativeId: "claude-fable-5",
    records: kinds.map((kind) => ({
      kind: kind as AlternativeClaim["records"][number]["kind"],
      source: "test",
      observedAt: "2026-08-14",
      ...(kind === "authenticated_inventory" && digest !== undefined ? { digest } : {}),
    })),
  };
}

const FACTS: RouteFacts = {
  providerEnabled: true,
  authAvailable: true,
  runtime: "isolated_sandbox",
  filesystemAuthority: true,
  availableTools: ["workspace_files", "browser_mcp", "studio_docs_mcp", "media_mcp", "quality_mcp", "schedule_mcp"],
};

/**
 * A transparent-route decision, written out by hand because the resolver cannot
 * currently produce one: no claim carries `first_party_semantics`, so every
 * alternative refuses before it becomes a decision.
 *
 * Every catalog-derived field is copied from the real `cursor/claude-fable-5-high`
 * row. Revalidation now checks a stored decision against the row it names
 * (`catalog-agreement.ts`), so a fixture that disagreed with the catalog would
 * be refused for a catalog reason and prove nothing about evidence.
 */
function decision(overrides: Partial<RouteDecisionV1> = {}): RouteDecisionV1 {
  return {
    outcome: "decided",
    routeId: "r1",
    requested: { provider: "claude", model: "claude-fable-5", effort: "high" },
    effective: { provider: "cursor", token: "claude-fable-5-high", effort: "high" },
    equivalence: "exact",
    selectionKind: "pinned",
    reason: "exact_equivalent",
    evidenceRevision: EVIDENCE_REVISION,
    requirements: {
      runtime: "isolated_sandbox",
      harness: "cursor_agent",
      filesystemAuthority: true,
      tools: ["workspace_files", "browser_mcp", "studio_docs_mcp"],
      contextTokens: 1_000_000,
      billingIdentity: "cursor_team",
      resume: "same_thread",
    },
    ...overrides,
  };
}

describe("inventory_stale", () => {
  test("a claim citing an inventory the catalog no longer pins is stale, not unproven", () => {
    expect(evidenceRefusal(claim("some-other-inventory-digest"))).toBe("inventory_stale");
  });

  test("a claim citing the current pinned inventory is admissible", () => {
    expect(evidenceRefusal(claim(PINNED_CURSOR_INVENTORY.digest))).toBeNull();
  });

  test("a missing kind is still unproven — not stale", () => {
    expect(evidenceRefusal(claim(PINNED_CURSOR_INVENTORY.digest, ["authenticated_inventory"]))).toBe(
      "no_exact_equivalent",
    );
  });

  test("an inventory record with no digest cites an inventory nobody can identify", () => {
    expect(evidenceRefusal(claim(undefined))).toBe("inventory_unknown");
  });
});

describe("evidence_expired", () => {
  test("a stored cross-provider decision refuses when the evidence revision moved", () => {
    const result = revalidateRouteDecision(decision({ evidenceRevision: "2026-01-01+deadbeefcafe" }), FACTS);
    expect(result.outcome).toBe("unavailable");
    expect(result.outcome === "unavailable" && result.reason).toBe("evidence_expired");
  });

  /**
   * The revision check is the thing that distinguishes an EXPIRED pair from an
   * unproven one, and it still does — but "matching revision" is not by itself
   * a licence to replay.
   *
   * `catalogAgreementRefusal` re-asks the question `resolveRoute` asked before
   * it ever admitted a substitution: does a claim name THIS pair, and is it
   * `exact_proven`? No pair is proven today, so a stored cross-provider
   * decision fails closed whatever its revision says — which is the point. A
   * decision the resolver could never have produced must not replay just
   * because it was written down.
   */
  test("a matching revision is not on its own a licence to replay a substitution", () => {
    const result = revalidateRouteDecision(decision(), FACTS);
    expect(result.outcome).toBe("unavailable");
    // Not `evidence_expired`: the revision matches. The pair was never proven.
    expect(result.outcome === "unavailable" && result.reason).toBe("no_exact_equivalent");
  });

  test("a NATIVE decision is untouched by an evidence change — affected alternatives only", () => {
    // Resolved for real rather than hand-written: the point is that a decision
    // the resolver itself produced survives an evidence edit, and only a
    // resolver-produced decision proves that.
    const resolved = resolveRoute({ provider: "claude", model: "claude-fable-5", effort: "high", facts: FACTS });
    if (resolved.outcome !== "decided") throw new Error(`expected a decision, got ${resolved.reason}`);
    const native: RouteDecisionV1 = { ...resolved, evidenceRevision: "2026-01-01+deadbeefcafe" };
    expect(revalidateRouteDecision(native, FACTS).outcome).toBe("admitted");
  });
});
