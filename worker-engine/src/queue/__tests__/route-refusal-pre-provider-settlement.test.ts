/**
 * The pre-provider gate must settle a route refusal the way the in-stream path
 * already does.
 *
 * #1797's contract has two halves: a turn either runs exactly what was selected,
 * or it stops before provider execution with an honest typed reason.
 * `agent/loop.ts` gets the second half right for a refusal raised inside the
 * stream — it replaces the message with `routeRefusalMessage(reason)` and marks
 * the row non-recoverable. The gate at `agent-worker.ts`'s
 * `revalidateRouteDecision` raises the same typed error as a plain job crash, and
 * every fact the designer reads was derived somewhere that had never heard of a
 * refusal: the delivery budget, the prose, and the retry affordance.
 *
 * These tests pin the four facts that must agree across both paths, plus the
 * end-to-end proof that the prose actually survives the public boundary rather
 * than flattening to "The agent turn failed. Please retry."
 */

import { describe, expect, test } from "bun:test";
import { routeRefusalCopy, routeRefusalMessage } from "@/agent/model-capabilities/refusal-copy.ts";
import { RouteUnavailableError } from "@/agent/model-capabilities/revalidate.ts";
import { ROUTE_REFUSAL_REASONS, type RouteRefusalReason } from "@/agent/model-capabilities/types.ts";
import { sanitizeTaskConversationError } from "@/agent/public-agent-envelope.ts";
import { AgentFilesystemConfinementUnavailableError } from "@/runtime/agent-filesystem-policy.ts";
import { isTerminalOnFirstDelivery, isTurnFailureStreakExempt } from "../agent-turn-crash-disposition.ts";
import {
  classifyFinalDeliverySettlement,
  describeFinalDeliverySettlement,
  type FinalDeliverySettlement,
} from "../agent-turn-failure-cause.ts";
import { SandboxProviderReplayRefusedError } from "../sandbox-turn-checkout.ts";
import { FINAL_ATTEMPT_ERROR_MESSAGE } from "../terminal-session-settlement.ts";

const requested = { provider: "cursor", model: "cursor/claude-fable-5-high", effort: "high" } as const;

function refusal(reason: RouteRefusalReason): RouteUnavailableError {
  return new RouteUnavailableError({ outcome: "unavailable", reason, routeId: "route-1", requested });
}

function crash(error: unknown): FinalDeliverySettlement {
  return { kind: "delivery_crash", error };
}

/** The gate's own throw, as the cold-lease path wraps it. */
function wrapped(error: unknown): Error {
  return new Error("agent turn setup failed", { cause: new Error("sandbox lease", { cause: error }) });
}

describe("a pre-provider refusal never spends the delivery budget", () => {
  test("a typed route refusal is terminal on its first delivery", () => {
    // Three deliveries meant three sandbox create/restore/destroy cycles before
    // the designer was told anything, and the answer could not change: the same
    // selection meets the same closed contract and is refused identically.
    expect(isTerminalOnFirstDelivery(refusal("unsupported_effort"))).toBe(true);
  });

  test("a refusal wrapped in a cause chain is still terminal", () => {
    expect(isTerminalOnFirstDelivery(wrapped(refusal("mcp_tool_missing")))).toBe(true);
  });

  test("the filesystem boundary's refusal is terminal too", () => {
    const error = new AgentFilesystemConfinementUnavailableError("confinement unavailable");
    expect(isTerminalOnFirstDelivery(error)).toBe(true);
    expect(isTerminalOnFirstDelivery(wrapped(error))).toBe(true);
  });

  test("an ordinary crash keeps its full delivery budget", () => {
    expect(isTerminalOnFirstDelivery(new Error("provider socket died"))).toBe(false);
  });
});

describe("a pre-provider refusal reaches the designer as a refusal", () => {
  test("the settled message is the typed copy, not the exhausted-retries fallback", () => {
    const settled = describeFinalDeliverySettlement(crash(refusal("unsupported_effort")), FINAL_ATTEMPT_ERROR_MESSAGE);

    expect(settled.message).toBe(routeRefusalMessage("unsupported_effort"));
    expect(settled.message).not.toBe(FINAL_ATTEMPT_ERROR_MESSAGE);
    expect(settled.message).toContain("cannot run at the reasoning level you asked for");
  });

  test("the refusal is not recoverable: retrying the same selection cannot succeed", () => {
    const settled = describeFinalDeliverySettlement(crash(refusal("mcp_tool_missing")), FINAL_ATTEMPT_ERROR_MESSAGE);

    expect(settled.recoverable).toBe(false);
  });

  test("a refusal found only through a wrapping cause chain still gets its own copy", () => {
    const settled = describeFinalDeliverySettlement(
      crash(wrapped(refusal("auth_unavailable"))),
      FINAL_ATTEMPT_ERROR_MESSAGE,
    );

    expect(settled.message).toBe(routeRefusalMessage("auth_unavailable"));
    expect(settled.recoverable).toBe(false);
  });

  // Every reason in the closed vocabulary, so a reason added later cannot ship
  // with copy the public boundary silently flattens.
  for (const reason of ROUTE_REFUSAL_REASONS) {
    test(`the refusal reason ${reason} survives the public boundary verbatim`, () => {
      const settlement = crash(refusal(reason));
      const settled = describeFinalDeliverySettlement(settlement, FINAL_ATTEMPT_ERROR_MESSAGE);
      const cause = classifyFinalDeliverySettlement(settlement);

      expect(cause).toBe("route_refused_before_provider");
      // The whole point: the sanitizer admits this prose only when the cause code
      // AND the reserved prefix agree. Anything else flattens to the generic
      // "The agent turn failed. Please retry." the designer used to get.
      expect(sanitizeTaskConversationError(settled.message, cause)).toBe(routeRefusalMessage(reason));
      expect(sanitizeTaskConversationError(settled.message, cause)).toContain(routeRefusalCopy(reason));
      expect(settled.recoverable).toBe(false);
    });
  }

  test("the generic fallback is unchanged for everything that is not a refusal", () => {
    const settled = describeFinalDeliverySettlement(crash(new Error("runtime explode")), FINAL_ATTEMPT_ERROR_MESSAGE);

    expect(settled.message).toBe(FINAL_ATTEMPT_ERROR_MESSAGE);
    expect(settled.recoverable).toBe(true);
  });

  test("a durable retry rejection keeps the fallback and stays recoverable", () => {
    const settled = describeFinalDeliverySettlement(
      { kind: "durable_retry_rejected", reason: "side_effects_persisted" },
      FINAL_ATTEMPT_ERROR_MESSAGE,
    );

    expect(settled.message).toBe(FINAL_ATTEMPT_ERROR_MESSAGE);
    expect(settled.recoverable).toBe(true);
  });
});

describe("a pre-provider refusal is not provider ill-health", () => {
  test("a refusal does not move the consecutive-failure streak", () => {
    // The breaker archives a session after a run of consecutive failures. A
    // designer who picks an unavailable model three times would otherwise have a
    // perfectly healthy chat archived for asking a question Studio never sent.
    expect(isTurnFailureStreakExempt(refusal("provider_unavailable"))).toBe(true);
    expect(isTurnFailureStreakExempt(wrapped(refusal("provider_unavailable")))).toBe(true);
  });

  test("a replay refusal keeps its existing exemption", () => {
    expect(isTurnFailureStreakExempt(new SandboxProviderReplayRefusedError())).toBe(true);
  });

  test("a real failed turn still counts", () => {
    expect(isTurnFailureStreakExempt(new Error("provider socket died"))).toBe(false);
  });
});
