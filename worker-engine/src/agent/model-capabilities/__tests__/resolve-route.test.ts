import { describe, expect, test } from "bun:test";
import { CAPABILITY_ROWS } from "../catalog.ts";
import { ALTERNATIVE_CLAIMS } from "../evidence.ts";
import {
  type ResolveRouteInput,
  type RouteFacts,
  resolveCursorEffortEquivalence,
  resolveRoute,
} from "../resolve-route.ts";
import { ROUTE_REFUSAL_REASONS, ROUTE_SUCCESS_REASONS, SANDBOX_LIFECYCLE_REASONS, STUDIO_EFFORTS } from "../types.ts";

const NATIVE_FACTS: RouteFacts = {
  providerEnabled: true,
  authAvailable: true,
  runtime: "host",
  filesystemAuthority: true,
  availableTools: ["workspace_files", "browser_mcp", "studio_docs_mcp", "media_mcp", "quality_mcp", "schedule_mcp"],
};

const CURSOR_FACTS: RouteFacts = {
  providerEnabled: true,
  authAvailable: true,
  runtime: "isolated_sandbox",
  filesystemAuthority: true,
  availableTools: ["workspace_files", "browser_mcp", "studio_docs_mcp"],
};

function input(overrides: Partial<ResolveRouteInput> = {}): ResolveRouteInput {
  return { provider: "claude", model: "claude-fable-5", effort: "high", facts: NATIVE_FACTS, ...overrides };
}

describe("native selections", () => {
  test("an exactly supported native pair is admitted", () => {
    const result = resolveRoute(input());
    expect(result.outcome).toBe("decided");
    if (result.outcome !== "decided") return;
    expect(result.effective).toEqual({ provider: "claude", token: "claude-fable-5", effort: "high" });
    expect(result.equivalence).toBe("exact");
    expect(result.reason).toBe("native_exact");
    expect(result.requirements.billingIdentity).toBe("studio_native_key");
    expect(result.requirements.contextTokens).toBe(1_000_000);
  });

  test("Kimi K3 resolves as a fixed policy, not as the requested tier", () => {
    const result = resolveRoute(input({ provider: "opencode", model: "moonshotai/kimi-k3", effort: null }));
    expect(result.outcome).toBe("decided");
    if (result.outcome !== "decided") return;
    expect(result.equivalence).toBe("fixed_policy");
    expect(result.reason).toBe("fixed_policy");
    expect(result.effective.effort).toBe("xhigh");
    // The requested tuple survives verbatim: the UI must be able to show that
    // the caller asked for nothing and Studio pinned xhigh.
    expect(result.requested.effort).toBeNull();
  });

  test("a tier the model cannot express is refused before anything else", () => {
    // Kimi K3 is pinned to xhigh, so asking for high is asking for a tier that
    // will not run. gpt-5.3-codex is deliberately NOT this case: it exposes no
    // tier at all, so an effort there contradicts nothing.
    const result = resolveRoute(input({ provider: "opencode", model: "moonshotai/kimi-k3", effort: "high" }));
    expect(result).toMatchObject({ outcome: "refused", reason: "unsupported_effort", equivalence: "unsupported" });
  });

  test("an unknown model is refused rather than guessed at", () => {
    expect(resolveRoute(input({ model: "claude-opus-9" }))).toMatchObject({
      outcome: "refused",
      reason: "model_unavailable",
    });
  });

  test("a model requested under the wrong provider is refused", () => {
    expect(resolveRoute(input({ provider: "codex", model: "claude-fable-5" }))).toMatchObject({
      outcome: "refused",
      reason: "model_unavailable",
    });
  });
});

describe("missing facts fail closed", () => {
  const cases: ReadonlyArray<[string, Partial<RouteFacts>, string]> = [
    ["provider disabled", { providerEnabled: false }, "provider_unavailable"],
    ["no auth", { authAvailable: false }, "auth_unavailable"],
    ["no filesystem authority", { filesystemAuthority: false }, "filesystem_confinement_unavailable"],
    ["missing Studio MCP", { availableTools: ["workspace_files"] }, "mcp_tool_missing"],
  ];

  for (const [name, factOverride, reason] of cases) {
    test(`${name} refuses with ${reason}`, () => {
      const result = resolveRoute(input({ facts: { ...NATIVE_FACTS, ...factOverride } }));
      expect(result).toMatchObject({ outcome: "refused", reason });
    });
  }

  test("a Cursor row on an unconfined host runtime is refused", () => {
    const result = resolveRoute({
      provider: "cursor",
      model: "cursor/composer-2.5",
      effort: null,
      facts: { ...CURSOR_FACTS, runtime: "host" },
    });
    expect(result).toMatchObject({ outcome: "refused", reason: "runtime_capability_missing" });
  });
});

describe("transparent alternatives require full evidence", () => {
  test("an inventory-only alternative cannot produce an exact route", () => {
    const result = resolveRoute(
      input({ model: "claude-fable-5", effort: "high", alternativeId: "cursor/claude-fable-5-high" }),
    );
    // Cursor advertises the token and the tiers line up — and it is STILL
    // refused, because availability is not semantic identity.
    expect(result).toMatchObject({ outcome: "refused", reason: "no_exact_equivalent" });
  });

  test("an alternative with no recorded claim is refused", () => {
    const result = resolveRoute(input({ alternativeId: "cursor/gemini-3.1-pro" }));
    expect(result).toMatchObject({ outcome: "refused", reason: "no_exact_equivalent" });
  });

  test("an alternative that is not in the catalog at all is refused as unknown inventory", () => {
    expect(resolveRoute(input({ alternativeId: "cursor/claude-fable-6-high" }))).toMatchObject({
      outcome: "refused",
      reason: "inventory_unknown",
    });
  });

  test("a refusal never carries an effective selection", () => {
    const result = resolveRoute(input({ alternativeId: "cursor/claude-fable-5-high" }));
    expect(result).not.toHaveProperty("effective");
  });
});

describe("route identity is deterministic", () => {
  test("the same request resolves to the same routeId", () => {
    expect(resolveRoute(input()).routeId).toBe(resolveRoute(input()).routeId);
  });

  test("a different requested tier is a different route", () => {
    expect(resolveRoute(input({ effort: "high" })).routeId).not.toBe(resolveRoute(input({ effort: "low" })).routeId);
  });

  test("a decision the runtime changes is a different decision", () => {
    // The id has to separate decisions whose persisted requirements differ, or
    // a replay can match a stored decision that was made for another runtime.
    // These two resolve the same model on different runtimes, so they are two
    // decisions, not one seen twice.
    const onHost = resolveRoute(input({ facts: { ...NATIVE_FACTS, runtime: "host" } }));
    const inSandbox = resolveRoute(input({ facts: { ...NATIVE_FACTS, runtime: "isolated_sandbox" } }));
    expect(onHost.outcome).toBe("decided");
    expect(inSandbox.outcome).toBe("decided");
    if (onHost.outcome !== "decided" || inSandbox.outcome !== "decided") return;
    expect(onHost.requirements.runtime).not.toBe(inSandbox.requirements.runtime);
    expect(onHost.routeId).not.toBe(inSandbox.routeId);
  });

  test("a decision stamps the evidence revision, and no longer stamps a catalog one", () => {
    const result = resolveRoute(input());
    expect(result.evidenceRevision).toMatch(/^\d{4}-\d{2}-\d{2}\+[0-9a-f]{12}$/);
    // Retired: a catalog revision on a DECISION was never read, and using it to
    // short-circuit replay checks weakened them (`catalog-agreement.ts`). A
    // REFUSAL still carries one — it is transient, never replayed, and names
    // the rules the caller was refused under.
    expect(result).not.toHaveProperty("catalogRevision");
    const refused = resolveRoute({ ...input(), model: "not-a-model" });
    expect(refused.outcome).toBe("refused");
    expect(refused.outcome === "refused" && refused.catalogRevision).toMatch(/^\d{4}-\d{2}-\d{2}\+[0-9a-f]{12}$/);
  });
});

describe("route reasons and sandbox lifecycle reasons stay separate", () => {
  test("the two enums share no values", () => {
    // A sandbox acquisition failure must never be readable as a statement about
    // model equivalence — that is exactly how the Fable High incident was
    // misread as evidence about Cursor's Fable mapping.
    const routeReasons = new Set<string>([...ROUTE_SUCCESS_REASONS, ...ROUTE_REFUSAL_REASONS]);
    for (const lifecycle of SANDBOX_LIFECYCLE_REASONS) {
      expect({ lifecycle, isRouteReason: routeReasons.has(lifecycle) }).toEqual({ lifecycle, isRouteReason: false });
    }
  });

  test("reason values are unique across the success and refusal sets", () => {
    const all = [...ROUTE_SUCCESS_REASONS, ...ROUTE_REFUSAL_REASONS];
    expect(new Set(all).size).toBe(all.length);
  });
});

describe("resolveCursorEffortEquivalence", () => {
  const equivalence = (nativeModel: string, alternativeModel: string, requestedEffort: "low" | "high" | null) =>
    resolveCursorEffortEquivalence({ nativeModel, alternativeModel, requestedEffort });

  test("an omitted effort for Kimi K3 is NOT expressible as cursor high", () => {
    // The live silent downgrade: native Kimi runs a pinned max tier, and
    // `cursor/kimi-k3-high` runs high. Omitting the effort used to slip past
    // the old `effort !== undefined` guard entirely.
    const result = equivalence("moonshotai/kimi-k3", "cursor/kimi-k3-high", null);
    expect(result.expressible).toBe(false);
    expect(result.nativeEffort).toBe("xhigh");
    expect(result.alternativeEffort).toBe("high");
    expect(result.reason).toBe("unsupported_effort");
  });

  test("an explicit high for Kimi K3 is refused too", () => {
    expect(equivalence("moonshotai/kimi-k3", "cursor/kimi-k3-high", "high").expressible).toBe(false);
  });

  test("matching tiers are expressible", () => {
    const result = equivalence("claude-fable-5", "cursor/claude-fable-5-high", "high");
    expect(result).toMatchObject({ expressible: true, nativeEffort: "high", alternativeEffort: "high" });
  });

  test("a mismatched tier is not expressible", () => {
    expect(equivalence("claude-fable-5", "cursor/claude-fable-5-high", "low").expressible).toBe(false);
  });

  test("an omitted effort is not silently treated as high", () => {
    // Nothing in the adapters turns an absent effort into high, so an absent
    // effort cannot match a token that encodes high.
    expect(equivalence("claude-fable-5", "cursor/claude-fable-5-high", null)).toMatchObject({
      expressible: false,
      nativeEffort: null,
      alternativeEffort: "high",
    });
  });

  test("two bare tokens with no tier on either side match", () => {
    expect(equivalence("gpt-5.3-codex", "cursor/gpt-5.3-codex", null)).toMatchObject({
      expressible: true,
      nativeEffort: null,
      alternativeEffort: null,
    });
  });

  test("an unknown model is not expressible", () => {
    expect(equivalence("claude-opus-9", "cursor/claude-fable-5-high", "high")).toMatchObject({
      expressible: false,
      reason: "model_unavailable",
    });
  });
});

/**
 * The release criterion is that EVERY combination lands in one of the declared
 * states with a closed reason — not that a handful of chosen pairs do. The
 * cases above check the interesting branches; this one checks that no
 * combination escapes the classification at all, and that the two states
 * #1797 types but deliberately does not mount stay unreachable.
 */
describe("every combination is classified, and nothing unmounted is reachable", () => {
  const FACTS: RouteFacts = {
    providerEnabled: true,
    authAvailable: true,
    runtime: "isolated_sandbox",
    filesystemAuthority: true,
    availableTools: ["workspace_files", "browser_mcp", "studio_docs_mcp", "media_mcp", "quality_mcp", "schedule_mcp"],
  };
  const EFFORTS = [null, ...STUDIO_EFFORTS] as const;

  /** Every selection the catalog can express, plus every alternative the evidence proposes. */
  function everyResolution() {
    const results = [];
    for (const row of CAPABILITY_ROWS) {
      for (const effort of EFFORTS) {
        results.push({
          label: `${row.id}/${effort}`,
          result: resolveRoute(input({ provider: row.provider, model: row.id, effort, facts: FACTS })),
        });
      }
    }
    for (const claim of ALTERNATIVE_CLAIMS) {
      const native = CAPABILITY_ROWS.find((candidate) => candidate.id === claim.nativeId);
      if (!native) throw new Error(`claim names a native id the catalog does not have: ${claim.nativeId}`);
      for (const effort of EFFORTS) {
        results.push({
          label: `${claim.nativeId}->${claim.alternativeId}/${effort}`,
          result: resolveRoute(
            input({
              provider: native.provider,
              model: native.id,
              effort,
              alternativeId: claim.alternativeId,
              facts: FACTS,
            }),
          ),
        });
      }
    }
    return results;
  }

  test("no combination escapes a closed reason, and no refusal carries a selection", () => {
    const success = new Set<string>(ROUTE_SUCCESS_REASONS);
    const refusal = new Set<string>(ROUTE_REFUSAL_REASONS);
    const escaped: string[] = [];
    const resolutions = everyResolution();
    for (const { label, result } of resolutions) {
      if (result.outcome === "decided") {
        if (!success.has(result.reason)) escaped.push(`${label}: open success reason ${result.reason}`);
      } else {
        if (!refusal.has(result.reason)) escaped.push(`${label}: open refusal reason ${result.reason}`);
        // Widened to `string` on purpose: the field's type is the single
        // literal "unsupported", so comparing it directly narrows to `never`
        // and the check would only ever be a type assertion, not a runtime one.
        const claimed: string = result.equivalence;
        if (claimed !== "unsupported") escaped.push(`${label}: refusal claimed ${claimed}`);
        // A refusal that carried an effective selection would read as
        // "refused, but ran something else anyway". The type forbids the field,
        // so check the runtime value rather than narrowing it away.
        if (Object.hasOwn(result, "effective")) escaped.push(`${label}: refusal carried an effective selection`);
      }
    }
    expect(escaped).toEqual([]);
    expect(resolutions.length).toBeGreaterThan(0);
  });

  test("approximate and optimization stay typed but unreachable in this release", () => {
    // #1797: "Type the state, but do not mount it in this release" (approximate)
    // and "Keep Router/Auto out of the picker for this release" (optimization).
    // Mounting either without the opt-in copy and evidence gate it requires
    // would make Studio label a different model or tier as the user's own.
    const reachable = everyResolution()
      .map(({ result }) => (result.outcome === "decided" ? `${result.equivalence}/${result.selectionKind}` : "refused"))
      .toSorted();
    expect([...new Set(reachable)]).toEqual(["exact/pinned", "fixed_policy/pinned", "refused"]);
  });
});
