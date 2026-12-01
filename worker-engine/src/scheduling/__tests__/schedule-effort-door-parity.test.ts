/**
 * The schedule door and the chat door, given the SAME model/effort pair, must
 * reach the same verdict — and when that verdict is a refusal, the same typed
 * reason and the same user-facing copy.
 *
 * They did not. `normalizeScheduleModelConfig` let the catalog's `effort.fixed`
 * REPLACE the caller's explicit tier and only then handed the replacement to
 * `assertRequestedEffortSupported`, so the one admission boundary was shown a
 * value the caller never sent and passed it. A Kimi K3 schedule created at Low
 * returned 201 and then ran and displayed Max forever, with nothing saying the
 * tier had changed — and `RouteDecisionV1.requested.effort`, the durable record
 * of what the user ASKED for, recorded Max too. The chat door refused the very
 * same pair.
 *
 * This suite drives the REAL doors rather than the shared helper both of them
 * call, because the helper was never the thing that disagreed: the argument
 * handed to it was. It also compares the two refusals to EACH OTHER instead of
 * to a copy of the wording, so the parity claim cannot rot when the copy is
 * reworded.
 *
 * It lives under `src/scheduling/__tests__` deliberately. `src/api` and
 * `src/agent` are excluded wholesale from the Worker suites lane, so a parity
 * test placed next to the chat door would run in no CI lane at all.
 */

import { describe, expect, test } from "bun:test";
import { scheduleToolErrorText } from "@/agent/capabilities/schedule-tool.ts";
import { CAPABILITY_ROWS, capabilityRow } from "@/agent/model-capabilities/catalog.ts";
import type { StudioEffort } from "@/agent/model-capabilities/types.ts";
import { admitAgentTurnRoute } from "@/api/routes/agent-message-route-admission.ts";
import { ValidationError } from "@/shared/index.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { normalizeScheduleModelConfig } from "../model-config.ts";

/** Every model Studio pins to exactly one tier. Today that is Kimi K3 alone. */
const FIXED_POLICY_ROWS = CAPABILITY_ROWS.filter((row) => row.effort.fixed !== null);

const ALL_TIERS: readonly StudioEffort[] = ["low", "medium", "high", "xhigh"];

/**
 * Thrown by every injected probe. `admitAgentTurnRoute` documents that the
 * effort/model pair is rejected BEFORE any personal-credential lookup,
 * isolation probe or spend query — "a request that cannot run should not cost
 * anything to refuse" — so reaching a probe at all is proof the pair was
 * ADMITTED past the effort gate, and reaching one on a pair the door should
 * have refused is itself the failure.
 */
class ProbeReached extends Error {}

/**
 * The chat door, called for real. `null` means it admitted the pair; a
 * `ValidationError` is its refusal, verbatim.
 */
async function chatDoorRefusal(
  provider: AgentProviderId,
  model: string,
  effort: StudioEffort,
): Promise<ValidationError | null> {
  const probe = (): never => {
    throw new ProbeReached("admitted past the effort gate");
  };
  try {
    await admitAgentTurnRoute({
      requestedProvider: provider,
      requestedModel: model,
      reasoningEffort: effort,
      bindingLocked: false,
      allowReplayOnlyModel: false,
      cursorOperationalFallback: false,
      routingEnabled: false,
      cursorEnabled: false,
      cursorRouteInIsolatedRuntimes: false,
      fusionPrompt: null,
      probes: {
        readTeamModelAllowlist: probe,
        resolvePersonalCandidate: probe,
        isTurnIsolated: probe,
        isCursorSuppressed: probe,
        isCursorBudgetExceeded: probe,
        resolveNativeMcpRequirements: probe,
        assertCursorTurnAllowed: probe,
        // Added when #2492 made route FACTS part of admission. It belongs in
        // this set for the same reason as the others: reaching it at all means
        // the effort gate already let the pair through, which is exactly what
        // `ProbeReached` records.
        resolveRouteFacts: probe,
      },
    });
    return null;
  } catch (error) {
    if (error instanceof ValidationError) return error;
    if (error instanceof ProbeReached) return null;
    throw error;
  }
}

/** The schedule door, called for real. */
function scheduleDoorRefusal(provider: AgentProviderId, model: string, effort: StudioEffort): ValidationError | null {
  try {
    normalizeScheduleModelConfig({ provider, model, reasoningEffort: effort });
    return null;
  } catch (error) {
    if (error instanceof ValidationError) return error;
    throw error;
  }
}

describe("a fixed-tier model answers the same at both doors", () => {
  test("the catalog still declares at least one fixed-policy model", () => {
    // Without a row to test against, this whole suite would pass vacuously.
    expect(FIXED_POLICY_ROWS.length).toBeGreaterThan(0);
    expect(capabilityRow("moonshotai/kimi-k3")?.effort.fixed).toBe("xhigh");
  });

  for (const row of FIXED_POLICY_ROWS) {
    const pinned = row.effort.fixed as StudioEffort;
    const conflicting = ALL_TIERS.filter((tier) => tier !== pinned);

    test(`${row.id}: an explicitly requested tier it cannot honour is refused identically at both doors`, async () => {
      for (const tier of conflicting) {
        const chat = await chatDoorRefusal(row.provider, row.id, tier);
        const schedule = scheduleDoorRefusal(row.provider, row.id, tier);
        // The chat door is the reference behaviour; if it ever stops refusing,
        // this must fail rather than quietly assert "both doors accept".
        expect(chat).toBeInstanceOf(ValidationError);
        expect(schedule).toBeInstanceOf(ValidationError);
        expect(schedule?.message).toBe(chat?.message as string);
        expect(schedule?.fields).toEqual(chat?.fields as Record<string, string>);
        expect(schedule?.statusCode).toBe(chat?.statusCode as number);
      }
    });

    test(`${row.id}: the pinned tier itself is accepted at both doors`, async () => {
      expect(await chatDoorRefusal(row.provider, row.id, pinned)).toBeNull();
      expect(normalizeScheduleModelConfig({ provider: row.provider, model: row.id, reasoningEffort: pinned })).toEqual({
        provider: row.provider,
        model: row.id,
        reasoningEffort: pinned,
      });
    });

    test(`${row.id}: an OMITTED tier still takes the catalog's pinned tier`, () => {
      // The caller asked for nothing, so there is no request to preserve and
      // nothing is being overridden. The catalog's own answer is the honest
      // one, and it is what the schedule stores and fires at.
      for (const omitted of [undefined, null, ""]) {
        expect(
          normalizeScheduleModelConfig({ provider: row.provider, model: row.id, reasoningEffort: omitted }),
        ).toEqual({
          provider: row.provider,
          model: row.id,
          reasoningEffort: pinned,
        });
      }
    });
  }
});

/**
 * `POST /scheduled-runs` is only one of the schedule doors. The in-chat
 * capability and the stdio MCP tool reach the same normalizer, and both render
 * a failure as one line of text — so a refusal only helps if that line carries
 * the remedy the HTTP door returns in `fields`.
 */
describe("the agent-facing schedule tools carry the refusal's remedy, not just its headline", () => {
  test("a fixed-tier refusal names the tier the caller could have sent", () => {
    const refusal = scheduleDoorRefusal("opencode", "moonshotai/kimi-k3", "low");
    expect(refusal).toBeInstanceOf(ValidationError);
    const rendered = scheduleToolErrorText(refusal);
    // The headline alone ("reasoning_effort is fixed for this model") tells the
    // agent it was wrong without telling it what to do, so it can only guess.
    expect(rendered).toContain(refusal?.message as string);
    expect(rendered).toContain("xhigh");
    expect(rendered).toContain(refusal?.fields.reasoning_effort as string);
  });

  test("a plain Error still renders exactly as before", () => {
    expect(scheduleToolErrorText(new Error("schedule sch1 not found"))).toBe("Error: schedule sch1 not found");
    expect(scheduleToolErrorText("boom")).toBe("Error: boom");
  });

  test("a ValidationError with no fields adds nothing", () => {
    expect(scheduleToolErrorText(new ValidationError("title is required"))).toBe("Error: title is required");
  });
});

describe("the schedule door never stores a tier the caller did not ask for", () => {
  /**
   * The regression in one sentence: whatever `normalizeScheduleModelConfig`
   * RETURNS must equal the caller's tier whenever the caller supplied one. A
   * refusal is always an honest answer; a different tier never is.
   */
  test("every selectable model either refuses or returns the caller's own tier", () => {
    const rewritten: string[] = [];
    for (const row of CAPABILITY_ROWS.filter((entry) => entry.selectable)) {
      for (const tier of ALL_TIERS) {
        let resolved: string;
        try {
          resolved = normalizeScheduleModelConfig({
            provider: row.provider,
            model: row.id,
            reasoningEffort: tier,
          }).reasoningEffort;
        } catch (error) {
          if (!(error instanceof ValidationError)) throw error;
          continue;
        }
        if (resolved !== tier) rewritten.push(`${row.id}: asked ${tier}, stored ${resolved}`);
      }
    }
    expect(rewritten).toEqual([]);
  });
});
