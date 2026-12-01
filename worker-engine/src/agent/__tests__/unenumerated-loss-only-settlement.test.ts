import { describe, expect, test } from "bun:test";
import {
  buildWorkspaceSettlementReceipt,
  isKnownLossOnlySettlementFailure,
  isLossOnlySettlementFailure,
  isUnenumeratedLossOnlySettlementFailure,
  type WorkspaceSettlementReceiptInput,
} from "../workspace-settlement-receipt.ts";

/**
 * The sibling of `known-loss-only-settlement.test.ts`, for the loss the receipt
 * can count but cannot name.
 *
 * `settlementLoss` reports `unknown` for two unrelated situations. One is a
 * genuinely broken transfer or projection, which `settlementStage` independently
 * marks `failed`. The other -- the only one these predicates may admit -- is a
 * settlement that pulled and projected everything successfully over a complete
 * manifest, and still holds a skip group whose count is a lower bound or whose
 * unit is operations. These tests pin that seam, because the two shapes are
 * indistinguishable by `loss.certainty` alone.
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

/** Counted higher than the paths it can name: loss is real but unenumerated. */
const inexactCountSkip = {
  reason: "transfer_failed",
  count: 4,
  paths: ["site/one.css"],
};

/** An operations-unit skip names no path at all, by construction. */
const operationsSkip = {
  reason: "projection_failed",
  count: 2,
  unit: "operations" as const,
  paths: [],
};

describe("unenumerated-loss-only settlement failure", () => {
  test("a counted but unnamed loss must not also be called a conversation error", () => {
    const receipt = settledWith({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [inexactCountSkip],
      },
    });

    // Durable truth is untouched: the save really was incomplete, and the
    // receipt still cannot say which files were lost.
    expect(receipt.stage).toBe("failed");
    expect(receipt.loss.certainty).toBe("unknown");

    expect(isUnenumeratedLossOnlySettlementFailure(receipt)).toBe(true);
    expect(isLossOnlySettlementFailure(receipt)).toBe(true);
    // The enumerated-loss predicate keeps its narrower meaning.
    expect(isKnownLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("an operations-unit skip over a healthy transfer is loss-only", () => {
    const receipt = settledWith({
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [operationsSkip],
      },
    });
    expect(receipt.loss.certainty).toBe("unknown");
    expect(isUnenumeratedLossOnlySettlementFailure(receipt)).toBe(true);
  });

  test("a failed pull stays a real failure: the transfer itself broke", () => {
    const receipt = settledWith({
      pull: {
        status: "failed",
        manifestComplete: true,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [inexactCountSkip],
      },
    });
    expect(receipt.loss.certainty).toBe("unknown");
    expect(isUnenumeratedLossOnlySettlementFailure(receipt)).toBe(false);
    expect(isLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("a failed project sync stays a real failure", () => {
    const receipt = settledWith({
      projectFiles: {
        status: "failed",
        mode: "failed",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [inexactCountSkip],
      },
    });
    expect(receipt.loss.certainty).toBe("unknown");
    expect(isUnenumeratedLossOnlySettlementFailure(receipt)).toBe(false);
    expect(isLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("an incomplete manifest stays a real failure: the pull never proved what existed", () => {
    const receipt = settledWith({
      pull: {
        status: "incomplete",
        manifestComplete: false,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [inexactCountSkip],
      },
    });
    expect(receipt.loss.certainty).toBe("unknown");
    expect(isUnenumeratedLossOnlySettlementFailure(receipt)).toBe(false);
    expect(isLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("a settlement still pending its project files is not loss-only", () => {
    // Stage `pulled` means projection has not run yet, so nothing has proved
    // what was saved. It must never be treated as a finished partial save.
    const receipt = settledWith({
      projectFiles: {
        status: "pending",
        mode: "successful",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [],
      },
    });
    expect(receipt.stage).toBe("pulled");
    expect(isUnenumeratedLossOnlySettlementFailure(receipt)).toBe(false);
    expect(isLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("a clean settlement is not loss-only under either predicate", () => {
    const receipt = settledWith();
    expect(receipt.stage).toBe("complete");
    expect(receipt.loss.certainty).toBe("none");
    expect(isUnenumeratedLossOnlySettlementFailure(receipt)).toBe(false);
    expect(isLossOnlySettlementFailure(receipt)).toBe(false);
  });

  test("the combined predicate admits enumerated loss too", () => {
    const receipt = settledWith({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [{ reason: "archive_metadata_invalid", count: 1, paths: ["site/partial.css"] }],
      },
    });
    expect(receipt.loss.certainty).toBe("known");
    expect(isLossOnlySettlementFailure(receipt)).toBe(true);
    // ...and the two members stay distinguishable.
    expect(isKnownLossOnlySettlementFailure(receipt)).toBe(true);
    expect(isUnenumeratedLossOnlySettlementFailure(receipt)).toBe(false);
  });
});
