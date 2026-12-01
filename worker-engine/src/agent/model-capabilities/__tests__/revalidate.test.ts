/**
 * Revalidation must answer "does the decision still hold?" and nothing else.
 * The tests that matter here are the ones proving it cannot quietly become a
 * second resolution: a refusal carries no effective selection, and a decision
 * admitted for a runtime CLASS is still refused when the acquired INSTANCE
 * cannot meet it.
 */

import { describe, expect, test } from "bun:test";
import { parseStoredRouteDecision, serializeRouteDecision } from "../persistence.ts";
import { type RouteFacts, resolveRoute } from "../resolve-route.ts";
import { RouteUnavailableError, revalidateRouteDecision } from "../revalidate.ts";
import type { RouteDecisionV1 } from "../types.ts";

const CLASS_FACTS: RouteFacts = {
  providerEnabled: true,
  authAvailable: true,
  runtime: "host",
  filesystemAuthority: true,
  availableTools: ["workspace_files", "browser_mcp", "studio_docs_mcp", "media_mcp", "quality_mcp", "schedule_mcp"],
};

function decided(overrides: Partial<RouteFacts> = {}, model = "claude-fable-5"): RouteDecisionV1 {
  const result = resolveRoute({
    provider: "claude",
    model,
    effort: "high",
    facts: { ...CLASS_FACTS, ...overrides },
  });
  if (result.outcome !== "decided") throw new Error(`expected a decision, got ${result.reason}`);
  return result;
}

describe("revalidateRouteDecision", () => {
  test("admits the same decision back when nothing moved", () => {
    const decision = decided();
    const result = revalidateRouteDecision(decision, CLASS_FACTS);
    expect(result.outcome).toBe("admitted");
    // The decision comes back byte-identical: revalidation returns what was
    // stored, it does not rebuild a decision of its own.
    expect(result.outcome === "admitted" && result.decision).toEqual(decision);
  });

  /**
   * The check the whole design rests on. `route-facts.ts` may assert what a
   * runtime CLASS can carry, because execution re-asks the question of the
   * instance that was actually acquired. If this ever stopped refusing, the
   * class-level assertion would silently become an invented pass.
   */
  test("refuses when the acquired instance cannot carry what the class was admitted for", () => {
    const decision = decided();
    const instanceWithoutTools: RouteFacts = { ...CLASS_FACTS, availableTools: ["workspace_files", "browser_mcp"] };
    const result = revalidateRouteDecision(decision, instanceWithoutTools);

    expect(result).toMatchObject({ outcome: "unavailable", reason: "mcp_tool_missing" });
    // No substituted route: the unavailable shape has no `effective` at all, so
    // "refused, but ran something else" is not expressible here.
    expect(result).not.toHaveProperty("effective");
    expect(result.outcome === "unavailable" && result.requested).toEqual(decision.requested);
  });

  /**
   * A duplicate was a way to drop a required tool while staying structurally
   * valid.
   *
   * `sameTools` compared the stored LIST's length against the catalog SET, so
   * `[project_files, project_files]` matched a two-tool row: same length, and
   * every entry declared. The decision then demanded only one tool, so the
   * runtime check passed as well — the edited decision cleared both gates and
   * ran without a tool the catalog requires. This is the case the "the demand
   * itself cannot be quietly weakened" comment in `catalog-agreement.ts` exists
   * to make impossible, and it goes through the real serializer and parser so
   * it fails if either side stops carrying the list faithfully.
   */
  test("a stored decision cannot drop a required tool by repeating another one", () => {
    const decision = decided();
    expect(decision.requirements.tools.length).toBeGreaterThan(1);

    const firstTool = decision.requirements.tools[0];
    if (firstTool === undefined) throw new Error("expected a tool to duplicate");
    const forged = parseStoredRouteDecision({
      ...serializeRouteDecision(decision),
      requirements: {
        ...serializeRouteDecision(decision).requirements,
        // Same length as the catalog row, one real demand.
        tools: decision.requirements.tools.map(() => firstTool),
      },
    });
    if (forged === null) throw new Error("expected the forged decision to parse");

    // Refused against facts that satisfy the weakened demand but NOT the
    // catalog row: without the fix this is `admitted`.
    expect(revalidateRouteDecision(forged, { ...CLASS_FACTS, availableTools: [firstTool] })).toMatchObject({
      outcome: "unavailable",
      reason: "mcp_tool_missing",
    });

    // And refused against the full runtime too: the disagreement is with the
    // catalog, so a generous runtime does not rescue it.
    expect(revalidateRouteDecision(forged, CLASS_FACTS)).toMatchObject({
      outcome: "unavailable",
      reason: "mcp_tool_missing",
    });

    // Order remains a serialization detail, so the fix did not tighten into
    // list equality.
    const reordered = parseStoredRouteDecision({
      ...serializeRouteDecision(decision),
      requirements: {
        ...serializeRouteDecision(decision).requirements,
        tools: [...decision.requirements.tools].reverse(),
      },
    });
    if (reordered === null) throw new Error("expected the reordered decision to parse");
    expect(revalidateRouteDecision(reordered, CLASS_FACTS).outcome).toBe("admitted");
  });

  test("refuses when the acquired instance is not carrying a filesystem policy", () => {
    expect(revalidateRouteDecision(decided(), { ...CLASS_FACTS, filesystemAuthority: false })).toMatchObject({
      outcome: "unavailable",
      reason: "filesystem_confinement_unavailable",
    });
  });

  const dynamicLosses: ReadonlyArray<[string, Partial<RouteFacts>, string]> = [
    ["provider turned off", { providerEnabled: false }, "provider_unavailable"],
    ["credential gone", { authAvailable: false }, "auth_unavailable"],
  ];
  for (const [name, override, reason] of dynamicLosses) {
    test(`refuses when a dynamic fact is lost: ${name}`, () => {
      expect(revalidateRouteDecision(decided(), { ...CLASS_FACTS, ...override })).toMatchObject({
        outcome: "unavailable",
        reason,
      });
    });
  }

  test("refuses an isolated-runtime decision asked to run on an unconfined host", () => {
    const isolated = decided({ runtime: "isolated_sandbox" });
    expect(isolated.requirements.runtime).toBe("isolated_sandbox");
    expect(revalidateRouteDecision(isolated, { ...CLASS_FACTS, runtime: "host" })).toMatchObject({
      outcome: "unavailable",
      reason: "runtime_capability_missing",
    });
  });

  test("admits a host decision running in a sandbox — strictly more confined, not a loss", () => {
    expect(revalidateRouteDecision(decided(), { ...CLASS_FACTS, runtime: "isolated_sandbox" }).outcome).toBe(
      "admitted",
    );
  });

  test("survives a storage round trip unchanged, then revalidates the stored copy", () => {
    const decision = decided();
    const stored = JSON.parse(JSON.stringify(serializeRouteDecision(decision))) as unknown;
    const readBack = parseStoredRouteDecision(stored);
    expect(readBack).toEqual(decision);
    expect(revalidateRouteDecision(readBack as RouteDecisionV1, CLASS_FACTS).outcome).toBe("admitted");
  });

  test("the thrown error names the reason and the requested route, and carries no route to run", () => {
    const result = revalidateRouteDecision(decided(), { ...CLASS_FACTS, authAvailable: false });
    if (result.outcome !== "unavailable") throw new Error("expected unavailable");
    const err = new RouteUnavailableError(result);
    expect(err.code).toBe("ROUTE_UNAVAILABLE");
    expect(err.reason).toBe("auth_unavailable");
    expect(err.requested).toEqual(result.requested);
    expect(err.message).toContain("auth_unavailable");
    expect(Object.keys(err)).not.toContain("effective");
  });
});
