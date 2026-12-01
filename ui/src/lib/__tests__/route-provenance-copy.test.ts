import { describe, expect, it } from "bun:test";
import type { AgentRouteProvenance } from "../../api/agent-session";
import { describeRouteSubstitution } from "../route-provenance-copy";

function route(over: Partial<AgentRouteProvenance> = {}): AgentRouteProvenance {
  return {
    requestedProvider: "claude",
    requestedModel: "claude-sonnet-5",
    effectiveProvider: "cursor",
    effectiveModel: "cursor/claude-sonnet-5-high",
    reasoningEffort: "high",
    reason: "explicit_binding",
    billingIdentity: "cursor_team",
    ...over,
  };
}

describe("describeRouteSubstitution", () => {
  /**
   * The whole point of the row: the user picked Claude, Cursor ran it, and the
   * transcript said only "Cursor Sonnet 5 High" with nothing to say a
   * substitution had happened.
   */
  it("names both sides when the route Studio ran is not the one requested", () => {
    const described = describeRouteSubstitution(route());
    expect(described).not.toBeNull();
    expect(described?.requestedLabel).toBe("Sonnet 5");
    expect(described?.effectiveLabel).toBe("Cursor Sonnet 5 High");
    expect(described?.reasonLabel).toBe("Explicit binding");
  });

  /** Requested == effective adds nothing the assistant row does not already
   *  say, so it renders nothing rather than repeating itself. */
  it("says nothing when the requested route is the one that ran", () => {
    expect(
      describeRouteSubstitution(
        route({ effectiveProvider: "claude", effectiveModel: "claude-sonnet-5", reason: null }),
      ),
    ).toBeNull();
  });

  it("treats a provider change alone as a substitution", () => {
    const described = describeRouteSubstitution(
      route({ requestedModel: "claude-sonnet-5", effectiveModel: "claude-sonnet-5", effectiveProvider: "cursor" }),
    );
    expect(described).not.toBeNull();
    expect(described?.requestedLabel).toBe("Sonnet 5");
  });

  /** An id the catalog does not know renders as itself. Falling back to a
   *  friendly-looking wrong name is the exact defect L3 fixed. */
  it("renders an unknown model id as itself rather than a confident wrong name", () => {
    const described = describeRouteSubstitution(route({ effectiveModel: "cursor/not-in-catalog-9" }));
    expect(described?.effectiveLabel).toBe("cursor/not-in-catalog-9");
  });

  /**
   * `cursor` is what the live dispatch path actually persists for a transparent
   * native→Cursor route — measured on a real turn, not assumed. The contract's
   * `ROUTE_SUCCESS_REASONS` are the set that will arrive once `resolveRoute`
   * owns dispatch, so both are mapped and neither blanks the line.
   */
  it("gives the reasons the live path actually writes a human name", () => {
    for (const [reason, expected] of [
      ["cursor", "Cursor equivalent"],
      ["cursor_budget_exhausted", "Cursor budget spent, ran native"],
      ["model_unmapped", "No Cursor equivalent"],
      ["personal_subscription", "Your own provider subscription"],
      ["native_exact", "Native exact"],
    ] as const) {
      expect(describeRouteSubstitution(route({ reason }))?.reasonLabel).toBe(expected);
    }
  });

  it("omits the reason when the stored route recorded none", () => {
    expect(describeRouteSubstitution(route({ reason: null }))?.reasonLabel).toBeNull();
  });

  /** A reason the UI has no copy for is shown as itself. It is a closed set
   *  server-side, but a new value must not render as blank. */
  it("shows an unmapped reason as its raw value", () => {
    expect(describeRouteSubstitution(route({ reason: "some_new_reason" }))?.reasonLabel).toBe("some_new_reason");
  });

  it("reports the tier the turn actually ran at when one was recorded", () => {
    expect(describeRouteSubstitution(route())?.effortLabel).toBe("High");
    expect(describeRouteSubstitution(route({ reasoningEffort: null }))?.effortLabel).toBeNull();
  });

  /**
   * A substituted turn is the one case where the payer cannot be worked out
   * from anything else on screen: the transcript names the model that ran, and
   * the account that was charged is invisible without this.
   */
  it("names the account a substituted turn was charged to", () => {
    // A Cursor-routed turn is billed to the person's Awesomic balance like any
    // other Studio turn, so naming Cursor's plan would point at the wrong payer.
    expect(describeRouteSubstitution(route())?.billingLabel).toBe("Charged to Awesomic");
    expect(describeRouteSubstitution(route({ billingIdentity: "personal_subscription" }))?.billingLabel).toBe(
      "Charged to your own subscription",
    );
  });

  /** A row written before charged identity was durable says nothing rather
   *  than naming Studio, which would be a guess presented as a fact. */
  it("stays silent about the payer on a row that never recorded one", () => {
    expect(describeRouteSubstitution(route({ billingIdentity: null }))?.billingLabel).toBeNull();
  });

  /** An unmapped value renders as itself: a raw token cannot mislead. */
  it("renders an unknown payer as itself rather than dropping it", () => {
    expect(describeRouteSubstitution(route({ billingIdentity: "some_future_payer" }))?.billingLabel).toBe(
      "some_future_payer",
    );
  });

  /**
   * The one substitution a production user can actually reach today.
   *
   * Every transparent Cursor equivalence is gated off (#1897 keeps Fable, Opus
   * and Sonnet native), so the picker cannot produce a requested/effective
   * mismatch. The retry path can: `agent-message.ts` sets
   * `cursorOperationalFallback` when a retry of a Cursor turn finds Cursor
   * execution suppressed, and `resolveCursorFirstExecutionRoute` then returns
   * the NATIVE route with `reason: "cursor_operational_fallback"` — requested
   * `cursor/...`, effective native, which is exactly what the notice exists to
   * announce.
   *
   * Pinning it here because the earlier reports on this stack said no live
   * pairing could render the notice at all. That was wrong, and an untested
   * reachable path is worse than an untested unreachable one.
   */
  it("renders for the Cursor operational retry fallback — the reachable live substitution", () => {
    const described = describeRouteSubstitution(
      route({
        requestedProvider: "cursor",
        requestedModel: "cursor/claude-fable-5-high",
        effectiveProvider: "claude",
        effectiveModel: "claude-fable-5",
        reason: "cursor_operational_fallback",
        billingIdentity: "studio_native_key",
      }),
    );
    expect(described).not.toBeNull();
    expect(described?.reasonLabel).toBe("Cursor unavailable, ran native");
    expect(described?.effectiveLabel).toBe("Fable 5");
    expect(described?.billingLabel).toBe("Charged to Awesomic");
  });
});
