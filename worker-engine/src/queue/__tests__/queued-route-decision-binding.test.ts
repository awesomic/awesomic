/**
 * A queued route decision has to describe the job that is about to run it.
 *
 * The delayed follow-up path takes its `RouteDecisionV1` from the queue
 * payload, which is process-boundary data. `parseStoredRouteDecision` proves
 * the payload is well-formed; it cannot prove the decision belongs here,
 * because a decision from another job parses exactly as cleanly. The persisted
 * decision then becomes the receipt the pre-provider revalidation is cut
 * against, so an unbound one would let a Cursor decision stand as the recorded
 * route of a Claude turn — and revalidation would confirm the wrong route still
 * held, on the record that exists to prove what actually ran.
 *
 * CI lane: the `queue` area of the "Worker suites" step, which does not exclude
 * this file.
 */

import { describe, expect, test } from "bun:test";
import { CAPABILITY_ROWS } from "@/agent/model-capabilities/catalog.ts";
import { type RouteFacts, resolveRoute } from "@/agent/model-capabilities/resolve-route.ts";
import type { RouteDecisionV1, ToolCapability } from "@/agent/model-capabilities/types.ts";
import {
  assertQueuedRouteDecisionBinding,
  type QueuedRouteBindingFacts,
  queuedRouteDecisionMatches,
} from "../queued-route-decision-binding.ts";

const DECISION: RouteDecisionV1 = {
  outcome: "decided",
  routeId: "route-1",
  requested: { provider: "claude", model: "claude-sonnet-5", effort: "high" },
  effective: { provider: "claude", token: "claude-sonnet-5", effort: { kind: "studio", tier: "high" } },
  equivalence: "exact",
  selectionKind: "native",
  reason: "requested_available",
  evidenceRevision: "rev-1",
  requirements: {
    runtime: "host",
    harness: "claude_code",
    filesystemAuthority: true,
    tools: ["project_files"],
    contextTokens: 200_000,
    billingIdentity: "studio_native_key",
    resume: "session_id",
  },
} as unknown as RouteDecisionV1;

/** A real Cursor row: the catalog strips the namespace, so token !== id. */
const CURSOR_MODEL = "cursor/gemini-3.8-flash-high";
const CURSOR_TOOLS: readonly ToolCapability[] = [
  "workspace_files",
  "browser_mcp",
  "studio_docs_mcp",
  "media_mcp",
  "quality_mcp",
  "schedule_mcp",
];

const MATCHING: QueuedRouteBindingFacts = {
  sessionProvider: "claude",
  effectiveModel: "claude-sonnet-5",
  requestedProvider: "claude",
  requestedModel: "claude-sonnet-5",
};

describe("queued route decision binding", () => {
  test("admits the decision that describes this job", () => {
    expect(queuedRouteDecisionMatches(DECISION, MATCHING)).toBe(true);
    expect(() => assertQueuedRouteDecisionBinding(DECISION, MATCHING)).not.toThrow();
  });

  /**
   * The regression. Each row is a valid decision that belongs to a DIFFERENT
   * route: structurally perfect, and wrong for this job.
   */
  const contradictions: ReadonlyArray<[string, QueuedRouteBindingFacts]> = [
    ["the worker claimed a different provider", { ...MATCHING, sessionProvider: "cursor" }],
    ["the job runs a different model", { ...MATCHING, effectiveModel: "claude-opus-5" }],
    ["the queued request named a different provider", { ...MATCHING, requestedProvider: "codex" }],
    ["the queued request named a different model", { ...MATCHING, requestedModel: "claude-opus-5" }],
  ];
  for (const [name, facts] of contradictions) {
    test(`refuses a valid decision when ${name}`, () => {
      expect(queuedRouteDecisionMatches(DECISION, facts)).toBe(false);
      expect(() => assertQueuedRouteDecisionBinding(DECISION, facts)).toThrow(
        /queued route decision contradicts the active session/,
      );
    });
  }

  /**
   * The regression, and the reason the fixture above could not catch it.
   *
   * `effective.token` is what the ADAPTER is sent. `catalog.ts` strips the
   * `cursor/` namespace for every Cursor row and keeps id === token only for
   * native ones, so a hand-built native fixture makes the two spaces look
   * identical and a raw string comparison passes by accident. Every Cursor row
   * in the catalog has token !== id, and comparing raw strings refused all of
   * them: admitted at the door, then killed at the pre-provider gate.
   *
   * This builds the decision through the REAL resolver rather than by hand, so
   * the token is whatever the catalog actually records, and it is checked
   * against the Studio id the worker actually carries.
   */
  test("a Cursor decision matches the Studio model id the worker carries", () => {
    const facts: RouteFacts = {
      providerEnabled: true,
      authAvailable: true,
      runtime: "isolated_sandbox",
      filesystemAuthority: true,
      availableTools: CURSOR_TOOLS,
    };
    const resolved = resolveRoute({ provider: "cursor", model: CURSOR_MODEL, effort: null, facts });
    if (resolved.outcome !== "decided") throw new Error(`expected a decision, got ${resolved.reason}`);

    // The two namespaces really are different here — if this ever stops being
    // true the case below has stopped proving anything.
    expect(resolved.effective.token).not.toBe(CURSOR_MODEL);

    expect(queuedRouteDecisionMatches(resolved, { sessionProvider: "cursor", effectiveModel: CURSOR_MODEL })).toBe(
      true,
    );

    // Still a real check: a different Cursor model is refused.
    expect(
      queuedRouteDecisionMatches(resolved, { sessionProvider: "cursor", effectiveModel: "cursor/composer-2.5" }),
    ).toBe(resolved.effective.token === "composer-2.5");

    // And the bare adapter token is NOT accepted as if it were a Studio id.
    expect(
      queuedRouteDecisionMatches(resolved, { sessionProvider: "cursor", effectiveModel: resolved.effective.token }),
    ).toBe(false);
  });

  test("every selectable Cursor row survives the gate it is admitted through", () => {
    // One case per row, because the failure was uniform across the cursor half
    // of the catalog and a single example would not have shown that.
    const rows = CAPABILITY_ROWS.filter((row) => row.provider === "cursor" && row.selectable);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const resolved = resolveRoute({
        provider: "cursor",
        model: row.id,
        effort: null,
        facts: {
          providerEnabled: true,
          authAvailable: true,
          runtime: "isolated_sandbox",
          filesystemAuthority: true,
          availableTools: CURSOR_TOOLS,
        },
      });
      if (resolved.outcome !== "decided") continue;
      expect(
        queuedRouteDecisionMatches(resolved, { sessionProvider: "cursor", effectiveModel: row.id }),
        `${row.id} was admitted and then refused at the gate`,
      ).toBe(true);
    }
  });

  test("an absent queued request is not a contradiction", () => {
    // A legacy payload carries no requested tuple. Treating "missing" as
    // "mismatched" would refuse every turn queued before the field existed.
    expect(
      queuedRouteDecisionMatches(DECISION, {
        sessionProvider: "claude",
        effectiveModel: "claude-sonnet-5",
      }),
    ).toBe(true);
  });

  test("an unknown effective model is not a contradiction", () => {
    // The worker resolves the model from the payload or the claimed session; a
    // session with neither yields null, and the provider check still applies.
    expect(queuedRouteDecisionMatches(DECISION, { sessionProvider: "claude", effectiveModel: null })).toBe(true);
    expect(queuedRouteDecisionMatches(DECISION, { sessionProvider: "codex", effectiveModel: null })).toBe(false);
  });
});
