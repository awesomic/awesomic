/**
 * Tests for `imports-send-guard.ts` — Fix-A.4 policy helper.
 *
 * Pinning the user-visible toast wording + the action shape the consumer
 * dispatches on. Both PromptBar and NewChatTypeCards depend on this; a
 * change here must be intentional.
 */

import { describe, expect, test } from "bun:test";
import { decidePostCommitImportGuard, decidePreSendImportGuard } from "../imports-send-guard";

describe("decidePreSendImportGuard", () => {
  test("no pending → action: send", () => {
    expect(decidePreSendImportGuard({ pending: 0 })).toEqual({ action: "send" });
  });

  test("1 pending → action: block, singular wording, info tone", () => {
    const decision = decidePreSendImportGuard({ pending: 1 });
    expect(decision.action).toBe("block");
    if (decision.action !== "block") throw new Error("expected block");
    expect(decision.toast.message).toContain("1 import");
    expect(decision.toast.message).not.toContain("imports to");
    expect(decision.toast.message).toContain("try again in a few seconds");
    expect(decision.toast.tone).toBe("info");
  });

  test("2+ pending → plural wording", () => {
    const decision = decidePreSendImportGuard({ pending: 3 });
    expect(decision.action).toBe("block");
    if (decision.action !== "block") throw new Error("expected block");
    expect(decision.toast.message).toContain("3 imports");
  });
});

describe("decidePostCommitImportGuard", () => {
  test("nothing committed, nothing failed → send (no imports were attached)", () => {
    expect(decidePostCommitImportGuard({ committed: 0, failed: 0 })).toEqual({ action: "send" });
  });

  test("all committed, nothing failed → send (happy path)", () => {
    expect(decidePostCommitImportGuard({ committed: 3, failed: 0 })).toEqual({ action: "send" });
  });

  test("0 committed AND failures > 0 → block, error tone", () => {
    const decision = decidePostCommitImportGuard({ committed: 0, failed: 2 });
    expect(decision.action).toBe("block");
    if (decision.action !== "block") throw new Error("expected block");
    expect(decision.toast.message).toContain("2 attached imports");
    expect(decision.toast.message).toContain("re-attach");
    expect(decision.toast.tone).toBe("error");
  });

  test("0 committed AND 1 failure → block, singular wording", () => {
    const decision = decidePostCommitImportGuard({ committed: 0, failed: 1 });
    expect(decision.action).toBe("block");
    if (decision.action !== "block") throw new Error("expected block");
    expect(decision.toast.message).toContain("1 attached import");
    // Singular: "import." not "imports."
    expect(decision.toast.message).not.toContain("attached imports");
  });

  test("partial: some committed AND some failed → warn, info tone", () => {
    const decision = decidePostCommitImportGuard({ committed: 2, failed: 1 });
    expect(decision.action).toBe("warn");
    if (decision.action !== "warn") throw new Error("expected warn");
    expect(decision.toast.message).toContain("1 import");
    expect(decision.toast.message).toContain("will be skipped");
    expect(decision.toast.tone).toBe("info");
  });

  test("partial plural: 3 of 5 failed → warn", () => {
    const decision = decidePostCommitImportGuard({ committed: 2, failed: 3 });
    expect(decision.action).toBe("warn");
    if (decision.action !== "warn") throw new Error("expected warn");
    expect(decision.toast.message).toContain("3 imports failed");
  });
});
