/**
 * `cause_code` for a turn whose PROVIDER work succeeded and whose Studio-owned
 * post-turn finalization then threw (`agent-worker.ts`'s `onSuccessfulTurn`
 * catch → `postTurnErr`).
 *
 * Wire-visible producer/consumer boundary: `agent_messages.content.cause_code`
 * is read by `admin-errors.ts`, `task-conversation-display.ts`, and the chat
 * error card. Per AGENTS.md it gets its own focused test.
 *
 * Production 2026-08-13 (issue #1870, path 3) recorded:
 *   `page: Target page, context or browser has been closed`
 * with no cause. That is Playwright's `TargetClosedError` from
 * `presentation-render-fit.ts`'s `context.newPage()`, carrying the api-name
 * prefix Playwright itself prepends — the provider turn had already completed.
 */

import { describe, expect, test } from "bun:test";
import { sanitizeTaskConversationError } from "@/agent/public-agent-envelope.ts";
import { WorkspaceBridgeContextIncompleteError } from "@/sandbox/bridge-diagnosis.ts";
import { classifyLiveTurnSettlement } from "../agent-turn-failure-cause.ts";

/** Verbatim production message, including Playwright's own `page: ` api-name prefix. */
const BROWSER_TARGET_CLOSED = "page: Target page, context or browser has been closed";

describe("classifyLiveTurnSettlement — a Studio post-turn finalization failure is attributed by position", () => {
  test("the browser teardown that ended finalization carries post_turn_finalization_failed", () => {
    expect(classifyLiveTurnSettlement(null, null, new Error(BROWSER_TARGET_CLOSED))).toBe(
      "post_turn_finalization_failed",
    );
  });

  test("any unrecognized post-turn throw is attributed too — the slot itself is the evidence", () => {
    // Not a prose guess: `agent-worker.ts` runs `onSuccessfulTurn` only when the
    // stream and done errors are both absent, so an error in this slot was
    // thrown by Studio's own finalization by construction.
    expect(classifyLiveTurnSettlement(null, null, new Error("checkpoint prune exploded"))).toBe(
      "post_turn_finalization_failed",
    );
  });

  test("a recognized signature still wins over the positional fallback", () => {
    // A workspace-bridge context failure thrown during finalization is still a
    // context failure; the positional cause is the floor, not an override.
    expect(classifyLiveTurnSettlement(null, null, new WorkspaceBridgeContextIncompleteError("pull"))).toBe(
      "workspace_context_incomplete",
    );
  });

  test("a provider-side failure is never relabelled as post-turn finalization", () => {
    // The stream error wins `selectTurnFailureError`, so the post-turn slot is
    // not the one being described and must not lend it its cause.
    expect(classifyLiveTurnSettlement(new Error("provider exploded"), null, new Error(BROWSER_TARGET_CLOSED))).toBe(
      undefined,
    );
  });

  test("a turn that failed carrying no error value at all stays unattributed", () => {
    expect(classifyLiveTurnSettlement(null, null, null)).toBe(undefined);
  });
});

describe("the raw Playwright api-name prefix never reaches user-visible copy", () => {
  test("`page:` is flattened by the public-boundary sanitizer, cause_code or not", () => {
    // `page` is Playwright's own api-name for `newPage()` (Bun renders the
    // stack frame without its class), not Studio copy. It is an internal
    // identifier and must never be shown to a designer.
    for (const causeCode of ["post_turn_finalization_failed", null] as const) {
      const sanitized = sanitizeTaskConversationError(BROWSER_TARGET_CLOSED, causeCode);
      expect(sanitized).not.toContain("page:");
      expect(sanitized).not.toContain("Target page");
      expect(sanitized).toBe("The agent turn failed. Please retry.");
    }
  });
});
