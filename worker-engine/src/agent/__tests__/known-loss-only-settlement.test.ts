import { describe, expect, test } from "bun:test";
import {
  buildWorkspaceSettlementReceipt,
  isKnownLossOnlySettlementFailure,
  type WorkspaceSettlementReceiptInput,
} from "../workspace-settlement-receipt.ts";

/**
 * A turn whose provider reply is durable and whose only settlement defect is a
 * fully enumerated set of unsaved paths. The receipt stays honestly `failed`;
 * the question this predicate answers is narrower: may the worker additionally
 * synthesize a conversational error for it?
 */
function settledWith(overrides: Partial<WorkspaceSettlementReceiptInput> = {}) {
  const base: WorkspaceSettlementReceiptInput = {
    pull: {
      status: "completed",
      manifestComplete: true,
      truncation: null,
      changedPaths: ["site/index.html"],
      deletedPaths: [],
      skipped: [],
    },
    projectFiles: {
      status: "completed",
      mode: "successful",
      manifest: [{ path: "site/index.html", deleted: false, kind: "file" as const }],
      syncedPaths: ["site/index.html"],
      updatedPaths: ["site/index.html"],
      deletedPaths: [],
      skipped: [],
    },
    publications: { status: "completed", artifacts: [], failures: [] },
  };
  return buildWorkspaceSettlementReceipt({ ...base, ...overrides });
}

/** Exactly one skipped path, exactly counted: the only shape that is `known`. */
const knownLossSkip = {
  reason: "archive_metadata_invalid",
  count: 1,
  paths: ["site/partial.css"],
};

describe("known-loss-only settlement failure", () => {
  test("a fully enumerated partial loss is the one case the worker must not also call a conversation error", () => {
    const receipt = settledWith({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["site/index.html"],
        deletedPaths: [],
        skipped: [knownLossSkip],
      },
    });

    // Durable truth is untouched: the save really was incomplete.
    expect(receipt.stage).toBe("failed");
    expect(receipt.loss.certainty).toBe("known");
    expect(receipt.loss.knownPaths).toEqual(["site/partial.css"]);

    expect(isKnownLossOnlySettlementFailure(receipt)).toBe(true);
  });

  test("a complete settlement with no loss is not a known-loss failure", () => {
    const receipt = settledWith();
    expect(receipt.stage).toBe("complete");
    expect(isKnownLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("unknown loss stays a real failure: the unsaved set is not enumerated", () => {
    const receipt = settledWith({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [{ reason: "transfer_failed", count: 4, paths: ["site/one.css"] }],
      },
    });
    expect(receipt.loss.certainty).toBe("unknown");
    expect(isKnownLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("an operations-unit skip keeps loss unknown and stays a real failure", () => {
    const receipt = settledWith({
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [{ reason: "projection_failed", count: 2, unit: "operations", paths: [] }],
      },
    });
    expect(receipt.loss.certainty).toBe("unknown");
    expect(isKnownLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("a failed pull is a real failure even when its skipped paths are enumerated", () => {
    const receipt = settledWith({
      pull: {
        status: "failed",
        manifestComplete: true,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [knownLossSkip],
      },
    });
    expect(receipt.stage).toBe("failed");
    expect(isKnownLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("a failed project sync is a real failure even when its skipped paths are enumerated", () => {
    const receipt = settledWith({
      projectFiles: {
        status: "failed",
        mode: "failed",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [knownLossSkip],
      },
    });
    expect(receipt.stage).toBe("failed");
    expect(isKnownLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("an incomplete manifest is a real failure: the pull never proved what existed", () => {
    const receipt = settledWith({
      pull: {
        status: "incomplete",
        manifestComplete: false,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [knownLossSkip],
      },
    });
    expect(receipt.stage).toBe("failed");
    expect(isKnownLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("a publication-only failure is carried by the notice, not by this predicate", () => {
    // `settlementStage` does not read `publications.status`, so this receipt
    // stays `complete`. The predicate must not claim it either way.
    const receipt = settledWith({
      publications: {
        status: "failed",
        artifacts: [],
        failures: [{ path: "site/index.html", message: "publish failed" }],
      },
    });
    expect(receipt.stage).toBe("complete");
    expect(isKnownLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("a non-loss skip reason never makes a settlement a known-loss failure", () => {
    const receipt = settledWith({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["site/index.html"],
        deletedPaths: [],
        skipped: [{ reason: "unchanged", count: 3, paths: ["a.css", "b.css", "c.css"] }],
      },
    });
    expect(receipt.stage).toBe("complete");
    expect(receipt.loss.certainty).toBe("none");
    expect(isKnownLossOnlySettlementFailure(receipt)).toBe(false);
  });
});
