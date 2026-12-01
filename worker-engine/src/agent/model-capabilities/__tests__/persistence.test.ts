import { describe, expect, test } from "bun:test";
import { decisionMatchesSelection, parseStoredRouteDecision, serializeRouteDecision } from "../persistence.ts";
import { type RouteFacts, resolveRoute } from "../resolve-route.ts";
import type { RouteDecisionV1 } from "../types.ts";

const FACTS: RouteFacts = {
  providerEnabled: true,
  authAvailable: true,
  runtime: "host",
  filesystemAuthority: true,
  availableTools: ["workspace_files", "browser_mcp", "studio_docs_mcp", "media_mcp", "quality_mcp", "schedule_mcp"],
};

function decide(model = "claude-fable-5", effort: "high" | null = "high"): RouteDecisionV1 {
  const result = resolveRoute({ provider: "claude", model, effort, facts: FACTS });
  if (result.outcome !== "decided") throw new Error(`expected a decision, got ${result.reason}`);
  return result;
}

describe("a decision survives storage unchanged", () => {
  test("round-trips exactly", () => {
    const decision = decide();
    expect(parseStoredRouteDecision(serializeRouteDecision(decision))).toEqual(decision);
  });

  test("round-trips through real JSON, as the database delivers it", () => {
    const decision = decide();
    const wire = JSON.parse(JSON.stringify(serializeRouteDecision(decision)));
    expect(parseStoredRouteDecision(wire)).toEqual(decision);
  });

  test("accepts a JSON string, since a text column or fixture can deliver one", () => {
    const decision = decide();
    expect(parseStoredRouteDecision(JSON.stringify(serializeRouteDecision(decision)))).toEqual(decision);
  });

  test("preserves a fixed policy and an omitted requested effort", () => {
    const result = resolveRoute({
      provider: "opencode",
      model: "moonshotai/kimi-k3",
      effort: null,
      facts: FACTS,
    });
    if (result.outcome !== "decided") throw new Error("expected a decision");
    const restored = parseStoredRouteDecision(serializeRouteDecision(result));
    // The distinction that matters: the user asked for nothing, Studio pinned
    // xhigh. Collapsing either side would lose why the tier is what it is.
    expect(restored?.requested.effort).toBeNull();
    expect(restored?.effective.effort).toBe("xhigh");
    expect(restored?.equivalence).toBe("fixed_policy");
  });
});

describe("an unreadable decision fails closed", () => {
  test("an absent column is a legacy row, not an error", () => {
    expect(parseStoredRouteDecision(undefined)).toBeNull();
    expect(parseStoredRouteDecision(null)).toBeNull();
  });

  const corruptions: ReadonlyArray<[string, (s: Record<string, unknown>) => void]> = [
    [
      "unknown version",
      (s) => {
        // 1 and 2 are the shapes this parser knows; anything else is a decision
        // written by code this build does not have.
        s.version = 3;
      },
    ],
    [
      "missing route id",
      (s) => {
        s.route_id = "";
      },
    ],
    [
      "unknown provider",
      (s) => {
        (s.requested as Record<string, unknown>).provider = "openai";
      },
    ],
    [
      "unknown effort",
      (s) => {
        (s.requested as Record<string, unknown>).effort = "ultra";
      },
    ],
    [
      "unknown equivalence",
      (s) => {
        s.equivalence = "probably";
      },
    ],
    [
      "refusal reason in a decision",
      (s) => {
        s.reason = "unsupported_effort";
      },
    ],
    [
      "unknown tool",
      (s) => {
        (s.requirements as Record<string, unknown>).tools = ["telepathy"];
      },
    ],
    [
      "missing context tokens",
      (s) => {
        (s.requirements as Record<string, unknown>).context_tokens = 0;
      },
    ],
    [
      "non-boolean filesystem authority",
      (s) => {
        (s.requirements as Record<string, unknown>).filesystem_authority = "yes";
      },
    ],
    [
      "unknown runtime",
      (s) => {
        (s.requirements as Record<string, unknown>).runtime = "laptop";
      },
    ],
  ];

  for (const [name, corrupt] of corruptions) {
    test(`throws on ${name} rather than returning a partial decision`, () => {
      const stored = JSON.parse(JSON.stringify(serializeRouteDecision(decide()))) as Record<string, unknown>;
      corrupt(stored);
      expect(() => parseStoredRouteDecision(stored)).toThrow("invalid persisted route decision");
    });
  }

  test("an extra key fails the read instead of being ignored", () => {
    // The failure mode this parser exists to avoid:
    // parseAgentMessageExecutionContext rebuilds from an allowlist, so an
    // unrecognised key vanishes on read. Reading around an unknown key is that
    // same behaviour wearing a different hat — it answers "here is the
    // decision" about a shape this code cannot fully account for.
    //
    // A legitimate future shape cannot reach here: `version` admits only the
    // shapes this build knows (1 and 2), so a writer that adds a field bumps the
    // version and is rejected on that. An extra key on a known version therefore
    // means the value did not come from this serializer, and replaying it would
    // replay something other than what the user chose.
    const stored = JSON.parse(JSON.stringify(serializeRouteDecision(decide()))) as Record<string, unknown>;
    stored.smuggled = { note: "ignored" };
    expect(() => parseStoredRouteDecision(stored)).toThrow();
  });

  test("an extra key inside any nested object fails the read too", () => {
    // Every level is a place a decision could be quietly altered, so the check
    // is not just on the outer object.
    for (const level of ["requested", "effective", "requirements"] as const) {
      const stored = JSON.parse(JSON.stringify(serializeRouteDecision(decide()))) as Record<
        string,
        Record<string, unknown>
      >;
      const nested = stored[level];
      if (!nested) throw new Error(`serializeRouteDecision stopped writing ${level}`);
      nested.smuggled = "ignored";
      expect(() => parseStoredRouteDecision(stored)).toThrow();
    }
  });
});

describe("replay is bound to the original selection", () => {
  test("matches its own requested tuple", () => {
    const decision = decide();
    expect(decisionMatchesSelection(decision, { provider: "claude", model: "claude-fable-5", effort: "high" })).toBe(
      true,
    );
  });

  test("does not match a different model, provider, or tier", () => {
    const decision = decide();
    expect(decisionMatchesSelection(decision, { provider: "claude", model: "claude-opus-5", effort: "high" })).toBe(
      false,
    );
    expect(decisionMatchesSelection(decision, { provider: "codex", model: "claude-fable-5", effort: "high" })).toBe(
      false,
    );
    expect(decisionMatchesSelection(decision, { provider: "claude", model: "claude-fable-5", effort: "low" })).toBe(
      false,
    );
    // An omitted effort is a different selection from an explicit one, even
    // when both would run the same tier.
    expect(decisionMatchesSelection(decision, { provider: "claude", model: "claude-fable-5", effort: null })).toBe(
      false,
    );
  });
});
