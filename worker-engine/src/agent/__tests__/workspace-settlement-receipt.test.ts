import { describe, expect, spyOn, test } from "bun:test";
import {
  buildWorkspaceSettlementReceipt,
  describeWorkspaceSettlementForLog,
  failedTurnWithheldMutations,
  MAX_WORKSPACE_SETTLEMENT_RECEIPT_COLLECTION_ENTRIES,
  MAX_WORKSPACE_SETTLEMENT_RECEIPT_EXPANDED_REFERENCES,
  MAX_WORKSPACE_SETTLEMENT_RECEIPT_JSON_BYTES,
  MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS,
  MAX_WORKSPACE_SETTLEMENT_RECEIPT_SKIP_GROUPS,
  mergeWorkspaceSettlementReceiptProgress,
  parseWorkspaceSettlementReceipt,
  serializeWorkspaceSettlementReceipt,
  type WorkspaceSettlementPublication,
  type WorkspaceSettlementReceipt,
} from "../workspace-settlement-receipt.ts";
import {
  decodeWorkspaceSettlementReceiptV2,
  WorkspaceSettlementReceiptDecodeBudget,
} from "../workspace-settlement-receipt-codec.ts";

const published: WorkspaceSettlementPublication = {
  path: "site/index.html",
  status: "published",
  publishId: "00000000-0000-0000-0000-000000000123",
  url: "https://launch.example.test/",
};

function storedReceipt(receipt: WorkspaceSettlementReceipt): Record<string, unknown> {
  return JSON.parse(serializeWorkspaceSettlementReceipt(receipt)) as Record<string, unknown>;
}

function parseStoredReceipt(receipt: WorkspaceSettlementReceipt): WorkspaceSettlementReceipt | null {
  return parseWorkspaceSettlementReceipt(serializeWorkspaceSettlementReceipt(receipt));
}

describe("workspace settlement receipt", () => {
  // The maximum-cardinality fixture can exceed Bun's default timeout under a loaded CI runner.
  test("serializes the actual path bound once in compact v2 and parses it back exactly", () => {
    const paths = Array.from(
      { length: MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS },
      (_, index) => `generated/file-${String(index).padStart(6, "0")}.txt`,
    );
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: paths,
        deletedPaths: [],
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: paths.map((path) => ({ path, deleted: false, kind: "file" as const })),
        syncedPaths: paths,
        updatedPaths: paths,
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });
    const serialized = serializeWorkspaceSettlementReceipt(receipt);
    const compact = JSON.parse(serialized) as { version: number; paths: string[] };

    expect(compact.version).toBe(2);
    expect(compact.paths).toHaveLength(MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS);
    expect(serialized.length).toBeLessThan(JSON.stringify(receipt).length / 2);
    expect(parseWorkspaceSettlementReceipt(serialized)).toEqual(receipt);
  }, 90_000);

  test("preserves control-byte filenames through durable serialization and recovery while rejecting NUL", () => {
    const controlPath = "odd/tab\tline\nname.txt";
    const pending = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: [controlPath],
        deletedPaths: [],
        skipped: [],
      },
      projectFiles: {
        status: "pending",
        mode: "successful",
        manifest: [{ path: controlPath, deleted: false, kind: "file" }],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "pending", artifacts: [], failures: [] },
    });
    expect(parseStoredReceipt(pending)).toEqual(pending);

    const recovered = buildWorkspaceSettlementReceipt({
      pull: pending.pull,
      projectFiles: {
        ...pending.projectFiles,
        status: "completed",
        syncedPaths: [controlPath],
        updatedPaths: [controlPath],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });
    const merged = mergeWorkspaceSettlementReceiptProgress(pending, recovered);
    const parsed = parseStoredReceipt(merged);

    expect(parsed).toEqual(merged);
    expect(parsed?.pull.changedPaths).toEqual([controlPath]);
    expect(parsed?.projectFiles.manifest).toEqual([{ path: controlPath, deleted: false, kind: "file" }]);
    expect(parsed?.projectFiles.syncedPaths).toEqual([controlPath]);

    const nulReceipt = structuredClone(merged);
    nulReceipt.projectFiles.syncedPaths = ["nul\0name.txt"];
    expect(() => serializeWorkspaceSettlementReceipt(nulReceipt)).toThrow(
      "invalid path in projectFiles.syncedPaths (nul_byte)",
    );

    // The error names the field and the shape, never the user's file name.
    const publicPathReceipt = structuredClone(merged);
    publicPathReceipt.publications.failures = [
      { path: controlPath, message: "publish failed", ambiguousAssets: ["/assets/private-logo.svg"] },
    ];
    let publicPathError: unknown;
    try {
      serializeWorkspaceSettlementReceipt(publicPathReceipt);
    } catch (error) {
      publicPathError = error;
    }
    expect(String(publicPathError)).toContain("invalid path in publications.failures.ambiguousAssets (absolute)");
    expect(String(publicPathError)).not.toContain("private-logo");

    const compactWithNul = storedReceipt(merged) as { paths: string[] } & Record<string, unknown>;
    compactWithNul.paths[0] = "nul\0name.txt";
    expect(parseWorkspaceSettlementReceipt(compactWithNul)).toBeNull();
  });

  test("rejects one path over the durable receipt cardinality bound", () => {
    const paths = Array.from(
      { length: MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS + 1 },
      (_, index) => `generated/file-${String(index).padStart(6, "0")}.txt`,
    );
    expect(() =>
      buildWorkspaceSettlementReceipt({
        pull: {
          status: "completed",
          manifestComplete: true,
          truncation: null,
          changedPaths: paths,
          deletedPaths: [],
          skipped: [],
        },
        projectFiles: {
          status: "completed",
          mode: "successful",
          manifest: paths.map((path) => ({ path, deleted: false, kind: "file" as const })),
          syncedPaths: paths,
          updatedPaths: paths,
          deletedPaths: [],
          skipped: [],
        },
        publications: { status: "completed", artifacts: [], failures: [] },
      }),
    ).toThrow(/receipt path bound/i);
  });

  test("admits the exact receipt-wide reference budget and rejects one cross-field reference over it", () => {
    expect(MAX_WORKSPACE_SETTLEMENT_RECEIPT_EXPANDED_REFERENCES).toBe(MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS * 6);
    const paths = Array.from(
      { length: MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS },
      (_, index) => `p/${String(index).padStart(6, "0")}`,
    );
    const exact = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: paths,
        deletedPaths: paths,
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: paths.map((path) => ({ path, deleted: false, kind: "file" as const })),
        syncedPaths: paths,
        updatedPaths: paths,
        deletedPaths: paths,
        skipped: [],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });
    const serialized = serializeWorkspaceSettlementReceipt(exact);
    expect(parseWorkspaceSettlementReceipt(serialized)).toEqual(exact);

    const compactOneOver = JSON.parse(serialized) as Record<string, unknown>;
    (compactOneOver.publications as Record<string, unknown>).artifacts = [{ path: 0, status: "skipped_non_html" }];
    expect(parseWorkspaceSettlementReceipt(compactOneOver)).toBeNull();
    expect(() =>
      serializeWorkspaceSettlementReceipt({
        ...exact,
        publications: {
          status: "completed",
          artifacts: [{ path: paths[0] as string, status: "skipped_non_html" }],
          failures: [],
        },
      }),
    ).toThrow(/global collection\/reference bound/i);
  });

  test("charges nested failure ranges before expansion and stops at the first exhausted failure", () => {
    const paths = Array.from(
      { length: MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS },
      (_, index) => `range/${String(index).padStart(6, "0")}`,
    );
    const compactReceipt = (failures: unknown[]) => ({
      version: 2,
      stage: "failed",
      paths,
      pull: {
        status: "not_required",
        manifestComplete: true,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "failed", artifacts: [], failures },
      loss: { certainty: "known", knownPaths: [] },
    });

    const exactBudget = new WorkspaceSettlementReceiptDecodeBudget();
    expect(
      exactBudget.consumeExpandedReferences(
        MAX_WORKSPACE_SETTLEMENT_RECEIPT_EXPANDED_REFERENCES - MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS - 1,
      ),
    ).toBeTrue();
    const exact = decodeWorkspaceSettlementReceiptV2(
      compactReceipt([
        {
          path: 0,
          message: "publication failed",
          missingAssets: { ranges: [0, MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS] },
        },
      ]),
      exactBudget,
    ) as { publications?: { failures?: Array<{ missingAssets?: string[] }> } } | null;
    expect(exact?.publications?.failures?.[0]?.missingAssets).toHaveLength(MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS);
    expect(exact?.publications?.failures?.[0]?.missingAssets?.at(-1)).toBe(paths.at(-1));

    for (const nestedField of ["missingAssets", "ambiguousAssets"] as const) {
      let laterRangeIndexReads = 0;
      const watchedRanges = () =>
        new Proxy([0, MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS], {
          get(target, property, receiver) {
            if (property === "0" || property === "1") laterRangeIndexReads++;
            return Reflect.get(target, property, receiver) as unknown;
          },
        });
      const repeatedFailures = Array.from({ length: 3 }, (_, index) => ({
        path: 0,
        message: `publication failed ${index}`,
        [nestedField]: {
          ranges: index === 0 ? [0, MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS] : watchedRanges(),
        },
      }));
      const exhaustedBudget = new WorkspaceSettlementReceiptDecodeBudget();
      expect(
        exhaustedBudget.consumeExpandedReferences(
          MAX_WORKSPACE_SETTLEMENT_RECEIPT_EXPANDED_REFERENCES -
            MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS -
            (repeatedFailures.length - 1),
        ),
      ).toBeTrue();

      expect(decodeWorkspaceSettlementReceiptV2(compactReceipt(repeatedFailures), exhaustedBudget)).toBeNull();
      expect(laterRangeIndexReads).toBe(0);
    }
  });

  test("admits the exact global collection budget and rejects one raw entry over it", () => {
    expect(MAX_WORKSPACE_SETTLEMENT_RECEIPT_COLLECTION_ENTRIES).toBe(MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS * 6);
    const paths = Array.from(
      { length: MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS },
      (_, index) => `c/${String(index).padStart(6, "0")}`,
    );
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: paths,
        deletedPaths: paths,
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: paths.map((path) => ({ path, deleted: false, kind: "file" as const })),
        syncedPaths: paths,
        updatedPaths: paths,
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });
    const compact = storedReceipt(receipt);
    const refs = Array.from({ length: MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS }, (_, index) => index);
    (compact.pull as Record<string, unknown>).changedPaths = refs;
    (compact.pull as Record<string, unknown>).deletedPaths = refs;
    (compact.projectFiles as Record<string, unknown>).syncedPaths = refs;
    (compact.projectFiles as Record<string, unknown>).updatedPaths = refs;
    (compact.projectFiles as Record<string, unknown>).deletedPaths = [];
    expect(parseWorkspaceSettlementReceipt(compact)).toEqual(receipt);

    const oneOver = {
      ...compact,
      projectFiles: { ...(compact.projectFiles as Record<string, unknown>), deletedPaths: [0] },
    };
    expect(parseWorkspaceSettlementReceipt(oneOver)).toBeNull();
  });

  test("rejects an oversized storage string before JSON.parse and accepts the exact UTF-8 byte bound", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "not_required",
        manifestComplete: true,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });
    const compact = storedReceipt(receipt);
    const emptyPadding = JSON.stringify({ ...compact, padding: "" });
    const paddingBytes = MAX_WORKSPACE_SETTLEMENT_RECEIPT_JSON_BYTES - Buffer.byteLength(emptyPadding);
    const atBound = JSON.stringify({ ...compact, padding: "x".repeat(paddingBytes) });
    expect(Buffer.byteLength(atBound)).toBe(MAX_WORKSPACE_SETTLEMENT_RECEIPT_JSON_BYTES);
    expect(parseWorkspaceSettlementReceipt(atBound)).toEqual(receipt);

    const oneOver = JSON.stringify({ ...compact, padding: "x".repeat(paddingBytes + 1) });
    const parseSpy = spyOn(JSON, "parse");
    try {
      expect(parseWorkspaceSettlementReceipt(oneOver)).toBeNull();
      expect(parseSpy).toHaveBeenCalledTimes(0);
    } finally {
      parseSpy.mockRestore();
    }
  });

  test("admits the exact durable skip-group cap per stage and rejects one group over it", () => {
    const skips = Array.from({ length: MAX_WORKSPACE_SETTLEMENT_RECEIPT_SKIP_GROUPS }, (_, index) => ({
      reason: `reason-${index}`,
      count: 1,
      paths: [`skipped-${index}.txt`],
    }));
    const exact = buildWorkspaceSettlementReceipt({
      pull: {
        status: "incomplete",
        manifestComplete: true,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: skips,
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: skips.map((entry, index) => ({
          ...entry,
          reason: `project-reason-${index}`,
          paths: [`project-skipped-${index}.txt`],
        })),
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });
    expect(parseStoredReceipt(exact)).toEqual(exact);

    const oneOver = {
      ...exact,
      pull: {
        ...exact.pull,
        skipped: [...exact.pull.skipped, { reason: "one-over", count: 1, paths: ["one-over.txt"] }],
      },
    };
    expect(() => serializeWorkspaceSettlementReceipt(oneOver)).toThrow(/global collection\/reference bound/i);

    const compactOneOver = storedReceipt(exact);
    const pull = compactOneOver.pull as Record<string, unknown>;
    pull.skipped = [...(pull.skipped as unknown[]), { reason: "one-over", count: 1, paths: [0] }];
    expect(parseWorkspaceSettlementReceipt(compactOneOver)).toBeNull();
  });

  test("a failed or stopped turn whose writes all saved settles complete", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["draft.md"],
        deletedPaths: [],
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "failed",
        manifest: [{ path: "draft.md", deleted: false, kind: "file" }],
        syncedPaths: ["draft.md"],
        updatedPaths: ["draft.md"],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "withheld", artifacts: [], failures: [] },
    });

    // The turn failing (or being stopped) is not a failed save; only a failed
    // pull/project sync or real loss may produce "We couldn't confirm...".
    expect(receipt.stage).toBe("complete");
    expect(receipt.projectFiles.mode).toBe("failed");
    expect(receipt.loss.certainty).toBe("none");
  });

  test("a failed-mode turn whose project sync failed still settles failed", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["draft.md"],
        deletedPaths: [],
        skipped: [],
      },
      projectFiles: {
        status: "failed",
        mode: "failed",
        manifest: [{ path: "draft.md", deleted: false, kind: "file" }],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "failed", artifacts: [], failures: [] },
    });
    expect(receipt.stage).toBe("failed");
  });

  test("a failed or stopped turn whose deletions and folder changes were withheld settles failed", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["draft.md"],
        deletedPaths: ["old.txt"],
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "failed",
        manifest: [
          { path: "draft.md", deleted: false, kind: "file" },
          { path: "new-empty", deleted: false, kind: "directory" },
          { path: "old.txt", deleted: true, kind: "file" },
        ],
        syncedPaths: ["draft.md"],
        updatedPaths: ["draft.md"],
        deletedPaths: [],
        skipped: [{ reason: "failed_turn_mutation_withheld", count: 2, paths: ["new-empty", "old.txt"] }],
      },
      publications: { status: "withheld", artifacts: [], failures: [] },
    });

    // The project did not get the turn's deletion and folder: the notice must name them.
    expect(failedTurnWithheldMutations(receipt.projectFiles).map((file) => file.path)).toEqual([
      "new-empty",
      "old.txt",
    ]);
    expect(receipt.stage).toBe("failed");
    expect(receipt.loss.certainty).toBe("none");
    expect(parseStoredReceipt(receipt)).toEqual(receipt);
  });

  test("a stopped turn that wrote a file into a new folder settles complete", () => {
    // Saving src/new/a.tsx creates src/new, so the folder is not a withheld change.
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["src/new/a.tsx"],
        deletedPaths: [],
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "failed",
        manifest: [
          { path: "src", deleted: false, kind: "directory" },
          { path: "src/new", deleted: false, kind: "directory" },
          { path: "src/new/a.tsx", deleted: false, kind: "file" },
          { path: "src/empty", deleted: false, kind: "directory" },
        ],
        syncedPaths: ["src/new/a.tsx"],
        updatedPaths: ["src/new/a.tsx"],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "withheld", artifacts: [], failures: [] },
    });

    expect(failedTurnWithheldMutations(receipt.projectFiles).map((file) => file.path)).toEqual(["src/empty"]);
    const withoutEmpty = buildWorkspaceSettlementReceipt({
      ...receipt,
      projectFiles: {
        ...receipt.projectFiles,
        manifest: receipt.projectFiles.manifest.filter((file) => file.path !== "src/empty"),
      },
    });
    expect(failedTurnWithheldMutations(withoutEmpty.projectFiles)).toEqual([]);
    expect(withoutEmpty.stage).toBe("complete");
  });

  test("a successful turn withholds nothing", () => {
    expect(
      failedTurnWithheldMutations({ mode: "successful", manifest: [{ path: "old.txt", deleted: true, kind: "file" }] }),
    ).toEqual([]);
  });

  test("a failed-mode receipt an earlier worker stored as failed still reads back as failed", () => {
    // Before stopped turns could settle complete, every failed-mode receipt was
    // stored `failed`, pending or settled. Such a row must keep parsing, or each
    // redelivery of it would requeue forever.
    for (const status of ["pending", "completed"] as const) {
      const current = buildWorkspaceSettlementReceipt({
        pull: {
          status: "completed",
          manifestComplete: true,
          truncation: null,
          changedPaths: ["draft.md"],
          deletedPaths: [],
          skipped: [],
        },
        projectFiles: {
          status,
          mode: "failed",
          manifest: [{ path: "draft.md", deleted: false, kind: "file" }],
          syncedPaths: status === "completed" ? ["draft.md"] : [],
          updatedPaths: status === "completed" ? ["draft.md"] : [],
          deletedPaths: [],
          skipped: [],
        },
        publications: { status: status === "completed" ? "withheld" : "pending", artifacts: [], failures: [] },
      });
      expect(current.stage).not.toBe("failed");
      const legacy = { ...current, stage: "failed" as const };

      expect(parseStoredReceipt(legacy)).toEqual(legacy);
    }
  });

  test("builds an exact complete receipt when pull, project sync, and publish all settle", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["site/index.html", "site/app.css"],
        deletedPaths: ["site/old.css"],
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [],
        syncedPaths: ["site/app.css", "site/index.html"],
        updatedPaths: ["site/app.css"],
        deletedPaths: ["site/old.css"],
        skipped: [],
      },
      publications: {
        status: "completed",
        artifacts: [published],
        failures: [],
      },
    });

    expect(receipt).toEqual({
      version: 1,
      stage: "complete",
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["site/app.css", "site/index.html"],
        deletedPaths: ["site/old.css"],
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [],
        syncedPaths: ["site/app.css", "site/index.html"],
        updatedPaths: ["site/app.css"],
        deletedPaths: ["site/old.css"],
        skipped: [],
      },
      publications: {
        status: "completed",
        artifacts: [published],
        failures: [],
      },
      loss: { certainty: "none", knownPaths: [] },
    });
  });

  test("reports known skipped paths without turning a complete manifest into unknown loss", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "incomplete",
        manifestComplete: true,
        truncation: {
          kind: "structural",
          fileCountCap: 0,
          totalCap: 0,
          oversized: 1,
          manifestEntryCap: 0,
          manifestBytesCap: 0,
          directoryCap: 0,
        },
        changedPaths: ["kept.txt"],
        deletedPaths: [],
        skipped: [{ reason: "oversized", count: 1, paths: ["videos/full.mov"] }],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [],
        syncedPaths: ["kept.txt"],
        updatedPaths: ["kept.txt"],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });

    expect(receipt.stage).toBe("failed");
    expect(receipt.loss).toEqual({ certainty: "known", knownPaths: ["videos/full.mov"] });
  });

  test("reports unknown loss when enumeration or exact skipped paths are incomplete", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "failed",
        manifestComplete: false,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [{ reason: "enumerate_failed", count: 1, paths: [] }],
      },
      projectFiles: {
        status: "pending",
        mode: "failed",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "pending", artifacts: [], failures: [] },
    });

    expect(receipt.stage).toBe("failed");
    expect(receipt.loss).toEqual({ certainty: "unknown", knownPaths: [] });
  });

  test("cannot claim complete when a producer reports an unresolved transfer skip", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["index.html"],
        deletedPaths: [],
        skipped: [{ reason: "transfer_failed", count: 1, paths: [] }],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [{ path: "index.html", deleted: false, kind: "file" }],
        syncedPaths: ["index.html"],
        updatedPaths: ["index.html"],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });

    expect(receipt).toMatchObject({ stage: "failed", loss: { certainty: "unknown", knownPaths: [] } });
    expect(receipt.pull.skipped).toEqual([{ reason: "transfer_failed", count: 1, paths: [] }]);
    expect(parseStoredReceipt(receipt)).toEqual(receipt);
  });

  test("successful pull accounting and confirmed deletion do not imply file loss", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: [".env"],
        deletedPaths: ["old.txt"],
        skipped: [
          { reason: "digest_match", count: 8, paths: [] },
          { reason: "delta_hash_unavailable", count: 1, paths: [] },
          { reason: "delete_empty_enumeration_confirmed", count: 1, paths: [] },
          { reason: "cleanup_failed", count: 1, paths: [] },
          {
            reason: "provider_internal",
            count: 2,
            paths: [".next/cache/webpack/0.pack", ".nuxt/cache/build.json"],
          },
        ],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [{ path: ".env", deleted: false, kind: "file" }],
        syncedPaths: [".env"],
        updatedPaths: [".env"],
        deletedPaths: ["old.txt"],
        skipped: [],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });

    expect(receipt.stage).toBe("complete");
    expect(receipt.loss).toEqual({ certainty: "none", knownPaths: [] });
  });

  test("publication-only failure stays visible without failing workspace settlement", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["index.html"],
        deletedPaths: [],
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [{ path: "index.html", deleted: false, kind: "file" }],
        syncedPaths: ["index.html"],
        updatedPaths: ["index.html"],
        deletedPaths: [],
        skipped: [],
      },
      publications: {
        status: "failed",
        artifacts: [],
        failures: [{ path: "index.html", message: "publish unavailable" }],
      },
    });

    expect(receipt.stage).toBe("complete");
    expect(receipt.publications).toEqual({
      status: "failed",
      artifacts: [],
      failures: [{ path: "index.html", message: "publish unavailable" }],
    });
    expect(receipt.loss).toEqual({ certainty: "none", knownPaths: [] });
  });

  test("same-reason progress merges disjoint exact skipped paths into a canonical count", () => {
    const receiptFor = (path: string) =>
      buildWorkspaceSettlementReceipt({
        pull: {
          status: "incomplete",
          manifestComplete: true,
          truncation: null,
          changedPaths: [],
          deletedPaths: [],
          skipped: [{ reason: "transfer_failed", count: 1, paths: [path] }],
        },
        projectFiles: {
          status: "completed",
          mode: "successful",
          manifest: [],
          syncedPaths: [],
          updatedPaths: [],
          deletedPaths: [],
          skipped: [],
        },
        publications: { status: "completed", artifacts: [], failures: [] },
      });

    const merged = mergeWorkspaceSettlementReceiptProgress(receiptFor("a.mov"), receiptFor("b.mov"));

    expect(merged.pull.skipped).toEqual([{ reason: "transfer_failed", count: 2, paths: ["a.mov", "b.mov"] }]);
    expect(merged.loss).toEqual({ certainty: "known", knownPaths: ["a.mov", "b.mov"] });
    expect(parseStoredReceipt(merged)).toEqual(merged);
  });

  test("same-reason progress keeps partial skipped path sets explicitly unknown", () => {
    const receiptFor = (path: string) =>
      buildWorkspaceSettlementReceipt({
        pull: {
          status: "incomplete",
          manifestComplete: true,
          truncation: null,
          changedPaths: [],
          deletedPaths: [],
          skipped: [{ reason: "transfer_failed", count: 2, paths: [path] }],
        },
        projectFiles: {
          status: "completed",
          mode: "successful",
          manifest: [],
          syncedPaths: [],
          updatedPaths: [],
          deletedPaths: [],
          skipped: [],
        },
        publications: { status: "completed", artifacts: [], failures: [] },
      });

    const merged = mergeWorkspaceSettlementReceiptProgress(receiptFor("known-a.mov"), receiptFor("known-b.mov"));

    expect(merged.pull.skipped).toEqual([
      {
        reason: "transfer_failed",
        count: 2,
        countExact: false,
        paths: ["known-a.mov", "known-b.mov"],
      },
    ]);
    expect(merged.loss).toEqual({ certainty: "unknown", knownPaths: ["known-a.mov", "known-b.mov"] });
    expect(parseStoredReceipt(merged)).toEqual(merged);
  });

  test("a lower-bound skip count survives parse and cannot become exact through another partial merge", () => {
    const partial = buildWorkspaceSettlementReceipt({
      pull: {
        status: "incomplete",
        manifestComplete: true,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [
          {
            reason: "transfer_failed",
            count: 4,
            countExact: false,
            paths: ["known-a.mov", "known-b.mov"],
          },
        ],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });
    const incoming = structuredClone(partial);
    const incomingSkip = incoming.pull.skipped[0];
    if (!incomingSkip) throw new Error("expected the partial skip fixture");
    incomingSkip.paths = ["known-c.mov"];

    const merged = mergeWorkspaceSettlementReceiptProgress(partial, incoming);

    expect(merged.pull.skipped).toEqual([
      {
        reason: "transfer_failed",
        count: 4,
        countExact: false,
        paths: ["known-a.mov", "known-b.mov", "known-c.mov"],
      },
    ]);
    expect(parseStoredReceipt(merged)).toEqual(merged);
    expect(merged.loss.certainty).toBe("unknown");
  });

  test("a stale complete CAS keeps richer failed-attempt facts while clearing resolved publication failures", () => {
    const current = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["index.html", "site/app.css"],
        deletedPaths: [],
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [
          { path: "index.html", deleted: false, kind: "file" },
          { path: "site/app.css", deleted: false, kind: "file" },
        ],
        syncedPaths: ["index.html", "site/app.css"],
        updatedPaths: ["index.html", "site/app.css"],
        deletedPaths: [],
        skipped: [],
      },
      publications: {
        status: "failed",
        artifacts: [],
        failures: [{ path: "index.html", message: "transient publish failure" }],
      },
    });
    const staleComplete = buildWorkspaceSettlementReceipt({
      pull: { ...current.pull, changedPaths: ["index.html"] },
      projectFiles: {
        ...current.projectFiles,
        manifest: [{ path: "index.html", deleted: false, kind: "file" }],
        syncedPaths: ["index.html"],
        updatedPaths: ["index.html"],
      },
      publications: { status: "completed", artifacts: [published], failures: [] },
    });

    expect(mergeWorkspaceSettlementReceiptProgress(current, staleComplete)).toMatchObject({
      stage: "complete",
      pull: { changedPaths: ["index.html", "site/app.css"] },
      projectFiles: {
        manifest: [
          { path: "index.html", deleted: false, kind: "file" },
          { path: "site/app.css", deleted: false, kind: "file" },
        ],
        syncedPaths: ["index.html", "site/app.css"],
      },
      publications: { status: "completed", artifacts: [published], failures: [] },
    });
  });

  test("a successful retry clears stale failure skips and cannot retain unknown loss", () => {
    const failed = buildWorkspaceSettlementReceipt({
      pull: {
        status: "failed",
        manifestComplete: false,
        truncation: null,
        changedPaths: ["index.html"],
        deletedPaths: [],
        skipped: [{ reason: "transfer_failed", count: 1, paths: [] }],
      },
      projectFiles: {
        status: "pending",
        mode: "successful",
        manifest: [{ path: "index.html", deleted: false, kind: "file" }],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [{ reason: "project_sync_failed", count: 1, paths: [] }],
      },
      publications: { status: "pending", artifacts: [], failures: [] },
    });
    const repaired = buildWorkspaceSettlementReceipt({
      pull: { ...failed.pull, status: "completed", manifestComplete: true, skipped: [] },
      projectFiles: {
        ...failed.projectFiles,
        status: "completed",
        syncedPaths: ["index.html"],
        updatedPaths: ["index.html"],
        skipped: [],
      },
      publications: { status: "completed", artifacts: [published], failures: [] },
    });

    expect(mergeWorkspaceSettlementReceiptProgress(failed, repaired)).toMatchObject({
      stage: "complete",
      pull: { skipped: [] },
      projectFiles: { skipped: [] },
      loss: { certainty: "none", knownPaths: [] },
    });
  });

  test("a concurrent superseded result cannot erase a proven URL for the same path", () => {
    const current = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: [published.path],
        deletedPaths: [],
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [{ path: published.path, deleted: false, kind: "file" }],
        syncedPaths: [published.path],
        updatedPaths: [published.path],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "pending", artifacts: [published], failures: [] },
    });
    const superseded = buildWorkspaceSettlementReceipt({
      ...current,
      publications: {
        status: "completed",
        artifacts: [{ path: published.path, status: "superseded", publishId: "later-loser" }],
        failures: [],
      },
    });

    expect(mergeWorkspaceSettlementReceiptProgress(current, superseded).publications.artifacts).toEqual([published]);
  });

  test("parses compact storage v2 returned as either objects or strings and rejects semantic v1 storage", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "not_required",
        manifestComplete: true,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });

    const serialized = serializeWorkspaceSettlementReceipt(receipt);
    expect(parseWorkspaceSettlementReceipt(JSON.parse(serialized))).toEqual(receipt);
    expect(parseWorkspaceSettlementReceipt(serialized)).toEqual(receipt);
    expect(parseWorkspaceSettlementReceipt(receipt)).toBeNull();
    expect(parseWorkspaceSettlementReceipt(JSON.stringify(receipt))).toBeNull();
  });

  test("returns canonical semantic truth without unknown compact-storage fields", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["b.txt", "a.txt"],
        deletedPaths: [],
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [],
        syncedPaths: ["b.txt", "a.txt"],
        updatedPaths: ["b.txt", "a.txt"],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });
    const compact = storedReceipt(receipt);
    compact.ignored = "not part of storage v2";
    (compact.pull as Record<string, unknown>).ignored = true;
    const parsed = parseWorkspaceSettlementReceipt(compact);

    expect(parsed).toEqual(receipt);
    expect(parsed).not.toHaveProperty("ignored");
    expect(parsed?.pull).not.toHaveProperty("ignored");
  });

  test("rejects malformed nested enums, unsafe paths, and non-HTTPS publication URLs", () => {
    const base = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["index.html"],
        deletedPaths: [],
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [],
        syncedPaths: ["index.html"],
        updatedPaths: ["index.html"],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "completed", artifacts: [published], failures: [] },
    });

    const invalidStage = storedReceipt(base);
    invalidStage.stage = "safe";
    expect(parseWorkspaceSettlementReceipt(invalidStage)).toBeNull();

    const invalidRef = storedReceipt(base);
    (invalidRef.projectFiles as Record<string, unknown>).syncedPaths = [999];
    expect(parseWorkspaceSettlementReceipt(invalidRef)).toBeNull();

    for (const artifact of [
      { path: 1, status: "published", url: "https://launch.example.test/" },
      { path: 1, status: "published", publishId: "publish" },
      { path: 1, status: "published", publishId: "publish", url: "http://launch.example.test/" },
      {
        path: 1,
        status: "superseded",
        publishId: "obsolete-publish",
        url: "https://current.example.test/",
      },
    ]) {
      const invalidPublication = storedReceipt(base);
      (invalidPublication.publications as Record<string, unknown>).artifacts = [artifact];
      expect(parseWorkspaceSettlementReceipt(invalidPublication)).toBeNull();
    }
  });

  test("rejects semantically forged complete and no-loss claims", () => {
    const base = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["index.html"],
        deletedPaths: [],
        skipped: [],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [],
        syncedPaths: ["index.html"],
        updatedPaths: ["index.html"],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "completed", artifacts: [published], failures: [] },
    });

    const forgedStage = storedReceipt(base);
    (forgedStage.pull as Record<string, unknown>).status = "failed";
    expect(parseWorkspaceSettlementReceipt(forgedStage)).toBeNull();

    const forgedPublication = storedReceipt(base);
    (forgedPublication.publications as Record<string, unknown>).failures = [
      { path: "index.html", message: "publish failed" },
    ];
    expect(parseWorkspaceSettlementReceipt(forgedPublication)).toBeNull();

    const malformedPublication = storedReceipt(base);
    (malformedPublication.publications as Record<string, unknown>).failures = [{ path: 0, message: "publish failed" }];
    expect(parseWorkspaceSettlementReceipt(malformedPublication)).toBeNull();

    const honestLoss = buildWorkspaceSettlementReceipt({
      ...base,
      pull: {
        ...base.pull,
        status: "incomplete",
        skipped: [{ reason: "oversized", count: 1, paths: ["large.mov"] }],
      },
    });
    const forgedLoss = storedReceipt(honestLoss);
    (forgedLoss.loss as Record<string, unknown>).certainty = "none";
    (forgedLoss.loss as Record<string, unknown>).knownPaths = [];
    expect(parseWorkspaceSettlementReceipt(forgedLoss)).toBeNull();
  });
});

describe("describeWorkspaceSettlementForLog", () => {
  function receiptWith(input: {
    pullSkipped?: {
      reason: string;
      count: number;
      paths: string[];
      unit?: "operations";
      countExact?: false;
    }[];
    projectSkipped?: {
      reason: string;
      count: number;
      paths: string[];
      unit?: "operations";
      countExact?: false;
    }[];
  }) {
    return buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
        manifestComplete: true,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: input.pullSkipped ?? [],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: input.projectSkipped ?? [],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });
  }

  test("a clean settlement reports complete with nothing lost", () => {
    const detail = describeWorkspaceSettlementForLog(receiptWith({}));

    expect(detail.settlement_stage).toBe("complete");
    expect(detail.settlement_loss).toBe("none");
    expect(detail.settlement_pull).toBe("completed");
    expect(detail.settlement_project_files).toBe("completed");
    expect(detail.settlement_publications).toBe("completed");
    expect(detail.settlement_manifest_complete).toBe(true);
    expect(detail.settlement_skip_reason).toBeNull();
    expect(detail.settlement_skips).toBeNull();
    expect(detail.settlement_skipped_count).toBe(0);
  });

  test("names the reason a turn reported as an incomplete settlement", () => {
    const detail = describeWorkspaceSettlementForLog(
      receiptWith({ projectSkipped: [{ reason: "oversized", count: 1, paths: ["render/out.mp4"] }] }),
    );

    // The whole point: "did not complete" alone never said which reason.
    expect(detail.settlement_stage).toBe("failed");
    expect(detail.settlement_loss).toBe("known");
    expect(detail.settlement_skip_reason).toBe("oversized");
    expect(detail.settlement_skips).toBe("oversized=1");
    expect(detail.settlement_skipped_count).toBe(1);
  });

  test("blames the largest loss-bearing reason and breaks ties by name", () => {
    const detail = describeWorkspaceSettlementForLog(
      receiptWith({
        pullSkipped: [{ reason: "transfer_failed", count: 5, paths: [] }],
        projectSkipped: [{ reason: "oversized", count: 2, paths: [] }],
      }),
    );

    expect(detail.settlement_skip_reason).toBe("transfer_failed");
    expect(detail.settlement_skips).toBe("oversized=2,transfer_failed=5");

    const tied = describeWorkspaceSettlementForLog(
      receiptWith({
        pullSkipped: [{ reason: "transfer_failed", count: 2, paths: [] }],
        projectSkipped: [{ reason: "oversized", count: 2, paths: [] }],
      }),
    );

    expect(tied.settlement_skip_reason).toBe("oversized");
  });

  test("blames a reason split across both settlement steps by its combined total", () => {
    // Pull and project-file settlement count the same reason in separate
    // entries. Choosing the dominant reason from the raw entries let a split
    // reason lose to a smaller single one, so the line blamed `oversized` while
    // its own `settlement_skips` total showed `transfer_failed` was larger.
    const detail = describeWorkspaceSettlementForLog(
      receiptWith({
        pullSkipped: [{ reason: "transfer_failed", count: 3, paths: [] }],
        projectSkipped: [
          { reason: "transfer_failed", count: 3, paths: [] },
          { reason: "oversized", count: 4, paths: [] },
        ],
      }),
    );

    expect(detail.settlement_skip_reason).toBe("transfer_failed");
    expect(detail.settlement_skips).toBe("oversized=4,transfer_failed=6");
    expect(detail.settlement_skipped_count).toBe(10);
  });

  test("a non-loss reason is still counted but never blamed", () => {
    const detail = describeWorkspaceSettlementForLog(
      receiptWith({ projectSkipped: [{ reason: "unchanged", count: 7, paths: [] }] }),
    );

    expect(detail.settlement_stage).toBe("complete");
    expect(detail.settlement_loss).toBe("none");
    expect(detail.settlement_skips).toBe("unchanged=7");
    // `unchanged` is an optimization, not a file the user lost.
    expect(detail.settlement_skip_reason).toBeNull();
    expect(detail.settlement_skipped_count).toBe(0);
  });

  test("a turn that never built a receipt is reported as such, not as complete", () => {
    const detail = describeWorkspaceSettlementForLog(null);

    expect(detail.settlement_stage).toBeNull();
    expect(detail.settlement_loss).toBeNull();
    expect(detail.settlement_skipped_count).toBe(0);
  });

  test("an inexact skip count is reported as a floor, not as a total", () => {
    const detail = describeWorkspaceSettlementForLog(
      receiptWith({
        pullSkipped: [{ reason: "transfer_failed", count: 4, countExact: false, paths: ["a.mov", "b.mov"] }],
      }),
    );

    // The receipt proved at least four; the log must not read as exactly four.
    expect(detail.settlement_skipped_count).toBe(4);
    expect(detail.settlement_count_certainty).toBe("lower_bound");
  });

  test("one inexact reason marks the whole line, exact reasons alone do not", () => {
    const exact = describeWorkspaceSettlementForLog(
      receiptWith({
        pullSkipped: [{ reason: "transfer_failed", count: 1, paths: ["a.mov"] }],
        projectSkipped: [{ reason: "unreadable", count: 1, paths: ["b.txt"] }],
      }),
    );
    expect(exact.settlement_count_certainty).toBe("exact");

    const mixed = describeWorkspaceSettlementForLog(
      receiptWith({
        pullSkipped: [{ reason: "transfer_failed", count: 1, paths: ["a.mov"] }],
        projectSkipped: [{ reason: "unreadable", count: 9, countExact: false, paths: ["b.txt"] }],
      }),
    );
    expect(mixed.settlement_count_certainty).toBe("lower_bound");
  });

  test("a settlement with nothing skipped is exact, and a missing receipt has no certainty", () => {
    expect(describeWorkspaceSettlementForLog(receiptWith({})).settlement_count_certainty).toBe("exact");
    expect(describeWorkspaceSettlementForLog(null).settlement_count_certainty).toBeNull();
  });

  test("an operational counter is never reported as a lost file", () => {
    // `total_cap` is an operations reason and is absent from the non-loss list,
    // so before the unit split this produced settlement_skipped_count=5 --
    // byte-identical to five genuinely lost files on a Sentry aggregate.
    const detail = describeWorkspaceSettlementForLog(
      receiptWith({ pullSkipped: [{ reason: "total_cap", count: 5, unit: "operations", paths: [] }] }),
    );

    expect(detail.settlement_skipped_count).toBe(0);
    expect(detail.settlement_skips).toBeNull();
    expect(detail.settlement_operations_skipped).toBe(5);
    expect(detail.settlement_operations).toBe("total_cap=5");
    // The stage is `failed`, so something must name why. No file was lost, so
    // the path reason is genuinely empty and the operational one carries it.
    expect(detail.settlement_stage).toBe("failed");
    expect(detail.settlement_skip_reason).toBeNull();
    expect(detail.settlement_operation_reason).toBe("total_cap");
    // The receipt refuses to call an operations-only settlement clean, and the
    // log line must not contradict it.
    expect(detail.settlement_loss).toBe("unknown");
  });

  test("one reason arriving as both units stays two numbers", () => {
    // Skip identity is `${unit}\0${reason}`, so this is two distinct entries
    // in the receipt. Merging them yielded `manifest_unreadable=6` -- one sum
    // spanning two units of measurement.
    const detail = describeWorkspaceSettlementForLog(
      receiptWith({
        pullSkipped: [{ reason: "manifest_unreadable", count: 4, unit: "operations", paths: [] }],
        projectSkipped: [{ reason: "manifest_unreadable", count: 2, paths: ["a.txt", "b.txt"] }],
      }),
    );

    expect(detail.settlement_skipped_count).toBe(2);
    expect(detail.settlement_skips).toBe("manifest_unreadable=2");
    expect(detail.settlement_operations_skipped).toBe(4);
    expect(detail.settlement_operations).toBe("manifest_unreadable=4");
    // Both units name the same reason here, and each names it from its own
    // total rather than one borrowing the other's.
    expect(detail.settlement_skip_reason).toBe("manifest_unreadable");
    expect(detail.settlement_operation_reason).toBe("manifest_unreadable");
  });

  test("a missing receipt reports no operations either", () => {
    const detail = describeWorkspaceSettlementForLog(null);

    expect(detail.settlement_operations_skipped).toBe(0);
    expect(detail.settlement_operations).toBeNull();
    expect(detail.settlement_operation_reason).toBeNull();
  });

  test("every pathless cap reason still names itself", () => {
    // These five carry no paths by construction, so the path reason is always
    // null for them. Before settlement_operation_reason existed, that meant a
    // failed stage with no reason at all -- the exact gap this PR closes.
    for (const reason of [
      "total_cap",
      "file_count_cap",
      "entry_count_cap",
      "directory_count_cap",
      "enumerate_failed",
    ]) {
      const detail = describeWorkspaceSettlementForLog(
        receiptWith({ pullSkipped: [{ reason, count: 2, unit: "operations", paths: [] }] }),
      );

      expect(detail.settlement_stage).toBe("failed");
      expect(detail.settlement_operation_reason).toBe(reason);
      expect(detail.settlement_skipped_count).toBe(0);
    }
  });

  test("no project path reaches the log detail", () => {
    const secret = "clients/acme/contract-draft.pdf";
    const detail = describeWorkspaceSettlementForLog(
      receiptWith({ projectSkipped: [{ reason: "transfer_failed", count: 1, paths: [secret] }] }),
    );

    // Paths are user data. The receipt keeps them; the log line must not.
    expect(JSON.stringify(detail)).not.toContain("acme");
    expect(JSON.stringify(detail)).not.toContain(secret);
    expect(detail.settlement_skip_reason).toBe("transfer_failed");
  });
});
