import { describe, expect, test } from "bun:test";

import { TURN_SETTLEMENT_STATES } from "@/queue/turn-settlement-store.ts";
import {
  buildTurnSettlementPublicReceipt,
  parseTurnSettlementPublicReceipt,
  serializeTurnSettlementPublicReceipt,
  TURN_SETTLEMENT_NOTICE_EXCLUDED_STATES,
  TURN_SETTLEMENT_NOTICE_STATES,
  TURN_SETTLEMENT_PUBLIC_RECEIPT_MAX_BYTES,
  TURN_SETTLEMENT_PUBLIC_RECEIPT_TARGET_BYTES,
  TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT,
  toTurnSettlementNotice,
} from "../turn-settlement-notice.ts";
import {
  buildWorkspaceSettlementReceipt,
  parseWorkspaceSettlementReceipt,
  serializeWorkspaceSettlementReceipt,
  type WorkspaceSettlementReceipt,
} from "../workspace-settlement-receipt.ts";

const SUPPORT_ID = "0123456789abcdef";

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const receipt = overrides.receipt as WorkspaceSettlementReceipt | undefined;
  const validatedReceipt = receipt
    ? parseWorkspaceSettlementReceipt(serializeWorkspaceSettlementReceipt(receipt))
    : null;
  const { receipt: _privateReceipt, ...publicOverrides } = overrides;
  return {
    state: "settlement_failed",
    resume_attempts: 0,
    support_id: SUPPORT_ID,
    phase: "host_context_apply",
    reason: "host_apply_failed",
    secondary_action: null,
    secondary_count: 0,
    ...publicOverrides,
    ...(validatedReceipt
      ? {
          public_receipt: JSON.parse(
            serializeTurnSettlementPublicReceipt(buildTurnSettlementPublicReceipt(validatedReceipt)),
          ) as unknown,
        }
      : {}),
  };
}

describe("settlement notice visibility", () => {
  test("an ordinary turn that settled on its own worker shows nothing", () => {
    expect(toTurnSettlementNotice(row({ state: "settled", resume_attempts: 0 }))).toBeNull();
  });

  test("a turn recovery had to finish shows a notice", () => {
    const notice = toTurnSettlementNotice(row({ state: "settled", resume_attempts: 1 }));
    expect(notice?.state).toBe("settled");
  });

  test("a settlement that did not complete shows a notice even without recovery", () => {
    expect(toTurnSettlementNotice(row({ state: "settlement_failed", resume_attempts: 0 }))?.state).toBe(
      "settlement_failed",
    );
  });

  test("a still-pending settlement shows a notice only once recovery has claimed it", () => {
    expect(toTurnSettlementNotice(row({ state: "settlement_pending", resume_attempts: 0 }))).toBeNull();
    expect(toTurnSettlementNotice(row({ state: "settlement_pending", resume_attempts: 2 }))?.state).toBe(
      "settlement_pending",
    );
  });

  test("a turn with no settlement row projects to nothing", () => {
    expect(toTurnSettlementNotice(null)).toBeNull();
    expect(toTurnSettlementNotice(undefined)).toBeNull();
  });

  /**
   * This test exists so a NEW settlement state cannot reach the client, or be
   * silently dropped from it, without someone choosing which.
   */
  test("every persisted settlement state is either shown or explicitly excluded", () => {
    expect([...TURN_SETTLEMENT_NOTICE_STATES, ...TURN_SETTLEMENT_NOTICE_EXCLUDED_STATES].sort()).toEqual(
      [...TURN_SETTLEMENT_STATES].sort(),
    );
  });

  test("a turn archived while it still owed saving says so, with or without a resume", () => {
    // Zero attempts is the ordinary shape here — the conversation ended before
    // any redelivery — so the resume-attempt threshold that silences a settled
    // turn must not silence this one.
    expect(toTurnSettlementNotice(row({ state: "archived", resume_attempts: 0 }))?.state).toBe("archived");
    expect(toTurnSettlementNotice(row({ state: "archived", resume_attempts: 3 }))?.state).toBe("archived");
  });

  test("an unknown state is not projected", () => {
    expect(toTurnSettlementNotice(row({ state: "settled_probably", resume_attempts: 3 }))).toBeNull();
  });
});

describe("settlement notice fields", () => {
  test("omits every display-unsafe durable path from every public sample without weakening exact counts", () => {
    const unsafePaths = [
      "controls/c0-\u0001.txt",
      "controls/c0-boundary-\u001f.txt",
      "controls/del-\u007f.txt",
      "controls/c1-\u0080.txt",
      "controls/c1-boundary-\u009f.txt",
      "controls/alm-\u061c.txt",
      "controls/lrm-\u200e.txt",
      "controls/rlm-\u200f.txt",
      "controls/line-\u2028.txt",
      "controls/paragraph-\u2029.txt",
      "controls/lre-\u202a.txt",
      "controls/rle-\u202b.txt",
      "controls/pdf-\u202c.txt",
      "controls/lro-\u202d.txt",
      "controls/rlo-\u202e.txt",
      "controls/lri-\u2066.txt",
      "controls/rli-\u2067.txt",
      "controls/fsi-\u2068.txt",
      "controls/pdi-\u2069.txt",
      "controls/inhibit-symmetric-swapping-\u206a.txt",
      "controls/nominal-digit-shapes-\u206f.txt",
    ];
    const safePaths = ["unicode/superscript-zero-\u2070.txt", "unicode/rocket-🚀.txt", "unicode/cafe\u0301.txt"];
    const allPaths = [...unsafePaths, ...safePaths];
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "incomplete",
        manifestComplete: true,
        truncation: null,
        changedPaths: allPaths,
        deletedPaths: [],
        skipped: [{ reason: "oversized", count: allPaths.length, paths: allPaths }],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: allPaths.map((path) => ({ path, deleted: false, kind: "file" as const })),
        syncedPaths: allPaths,
        updatedPaths: allPaths,
        deletedPaths: [],
        skipped: [],
      },
      publications: {
        status: "failed",
        artifacts: allPaths.map((path, index) => ({
          path,
          status: "published" as const,
          publishId: `publish-${index}`,
          url: `https://example.test/${index}`,
        })),
        failures: allPaths.map((path, index) => ({ path, message: `private failure ${index}` })),
      },
    });

    const durableRoundTrip = parseWorkspaceSettlementReceipt(serializeWorkspaceSettlementReceipt(receipt));
    expect(durableRoundTrip).toEqual(receipt);
    if (!durableRoundTrip) throw new Error("durable receipt round-trip failed");
    const projection = buildTurnSettlementPublicReceipt(durableRoundTrip);
    const expectedPublished = durableRoundTrip.publications.artifacts
      .filter((artifact) => safePaths.includes(artifact.path))
      .map(({ path, url }) => ({ path, url: url as string }));
    const expectedSafePaths = durableRoundTrip.projectFiles.syncedPaths.filter((path) => safePaths.includes(path));

    expect(projection.receipt.published).toEqual(expectedPublished);
    expect(projection.receipt.published_count).toBe(allPaths.length);
    expect(projection.receipt.published_omitted_count).toBe(unsafePaths.length);
    expect(projection.receipt.publication_failures).toEqual(
      expectedSafePaths.map((path) => ({ path, reason: "publication_failed" })),
    );
    expect(projection.receipt.publication_failures_count).toBe(allPaths.length);
    expect(projection.receipt.publication_failures_omitted_count).toBe(unsafePaths.length);
    expect(projection.receipt.synced).toEqual({
      count: allPaths.length,
      paths: expectedSafePaths,
      paths_omitted_count: unsafePaths.length,
    });
    expect(projection.receipt.skipped).toEqual([
      {
        source: "pull",
        reason: "too_large",
        count: allPaths.length,
        count_certainty: "exact",
        paths: expectedSafePaths,
        paths_omitted_count: unsafePaths.length,
      },
    ]);
    expect(projection.receipt.loss).toEqual({
      certainty: "known",
      known_count: allPaths.length,
      known_paths: expectedSafePaths,
      known_paths_omitted_count: unsafePaths.length,
    });
    expect(parseTurnSettlementPublicReceipt(serializeTurnSettlementPublicReceipt(projection))).toEqual(projection);
  });

  test("counts publication failures once per path without exposing differing private messages", () => {
    const receipt = buildWorkspaceSettlementReceipt({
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
        manifest: [],
        syncedPaths: ["site/index.html"],
        updatedPaths: ["site/index.html"],
        deletedPaths: [],
        skipped: [],
      },
      publications: {
        status: "failed",
        artifacts: [],
        failures: [
          { path: "site/index.html", message: "first private failure" },
          { path: "site/index.html", message: "different private failure" },
          { path: "site/other.html", message: "third private failure" },
        ],
      },
    });

    const projection = buildTurnSettlementPublicReceipt(receipt);

    expect(projection.receipt.publication_failures).toEqual([
      { path: "site/index.html", reason: "publication_failed" },
      { path: "site/other.html", reason: "publication_failed" },
    ]);
    expect(projection.receipt.publication_failures_count).toBe(2);
    expect(projection.receipt.publication_failures_omitted_count).toBe(0);
    expect(JSON.stringify(projection)).not.toContain("private failure");
  });

  test("the public receipt builder drops whole samples until it fits while preserving truth", () => {
    const longTail = "x".repeat(1_800);
    const artifacts = Array.from({ length: 20 }, (_, index) => ({
      path: `site/page-${index}-${longTail}.html`,
      status: "published" as const,
      publishId: `publish-${index}`,
      url: `https://example.test/${index}/${longTail}`,
    }));
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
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
      publications: { status: "completed", artifacts, failures: [] },
    });

    const projection = buildTurnSettlementPublicReceipt(receipt);
    const serialized = serializeTurnSettlementPublicReceipt(projection);
    expect(new TextEncoder().encode(serialized).byteLength).toBeLessThanOrEqual(
      TURN_SETTLEMENT_PUBLIC_RECEIPT_TARGET_BYTES,
    );
    expect(projection.receipt.published.length).toBe(5);
    expect(projection.receipt.published_count).toBe(20);
    expect(projection.receipt.published_omitted_count).toBe(20 - projection.receipt.published.length);
    expect(projection.receipt.published[0]?.url).toBe(artifacts[0]?.url);
    expect(parseTurnSettlementPublicReceipt(serialized)).toEqual(projection);
  });

  test("uses the exact 32 KiB builder tier and drops the whole sample one byte over", () => {
    const receiptForUrlSuffix = (suffixLength: number) =>
      buildWorkspaceSettlementReceipt({
        pull: {
          status: "completed",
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
        publications: {
          status: "completed",
          artifacts: [
            {
              path: "site/index.html",
              status: "published",
              publishId: "publish-boundary",
              url: `https://example.test/${"x".repeat(suffixLength)}`,
            },
          ],
          failures: [],
        },
      });
    const baseProjection = buildTurnSettlementPublicReceipt(receiptForUrlSuffix(0));
    const baseBytes = new TextEncoder().encode(serializeTurnSettlementPublicReceipt(baseProjection)).byteLength;
    const exactSuffixLength = TURN_SETTLEMENT_PUBLIC_RECEIPT_TARGET_BYTES - baseBytes;

    const exactProjection = buildTurnSettlementPublicReceipt(receiptForUrlSuffix(exactSuffixLength));
    expect(new TextEncoder().encode(serializeTurnSettlementPublicReceipt(exactProjection)).byteLength).toBe(
      TURN_SETTLEMENT_PUBLIC_RECEIPT_TARGET_BYTES,
    );
    expect(exactProjection.receipt.published).toHaveLength(1);

    const oneOverProjection = buildTurnSettlementPublicReceipt(receiptForUrlSuffix(exactSuffixLength + 1));
    expect(oneOverProjection.receipt.published).toEqual([]);
    expect(oneOverProjection.receipt.published_count).toBe(1);
    expect(oneOverProjection.receipt.published_omitted_count).toBe(1);
  });

  test("the public receipt parser rejects malformed, private, inconsistent, and oversized values", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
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
    const projection = buildTurnSettlementPublicReceipt(receipt);
    expect(parseTurnSettlementPublicReceipt("not-json")).toBeNull();
    const serializedProjection = serializeTurnSettlementPublicReceipt(projection);
    const serializedBytes = new TextEncoder().encode(serializedProjection).byteLength;
    const exactMaximum = `${" ".repeat(TURN_SETTLEMENT_PUBLIC_RECEIPT_MAX_BYTES - serializedBytes)}${serializedProjection}`;
    expect(new TextEncoder().encode(exactMaximum).byteLength).toBe(TURN_SETTLEMENT_PUBLIC_RECEIPT_MAX_BYTES);
    expect(parseTurnSettlementPublicReceipt(exactMaximum)).toEqual(projection);
    expect(parseTurnSettlementPublicReceipt(`${exactMaximum} `)).toBeNull();

    const privateProjection = structuredClone(projection) as unknown as Record<string, unknown>;
    (privateProjection.receipt as Record<string, unknown>).manifest = ["private.txt"];
    expect(parseTurnSettlementPublicReceipt(privateProjection)).toBeNull();

    const inconsistent = structuredClone(projection);
    inconsistent.receipt.published_count = 1;
    expect(parseTurnSettlementPublicReceipt(inconsistent)).toBeNull();

    const impossible = structuredClone(projection);
    impossible.receipt.loss.certainty = "known";
    impossible.receipt.loss.known_count = 1;
    impossible.receipt.loss.known_paths = ["lost.txt"];
    expect(parseTurnSettlementPublicReceipt(impossible)).toBeNull();

    const impossiblePulled = structuredClone(projection);
    impossiblePulled.stage = "pulled";
    expect(parseTurnSettlementPublicReceipt(impossiblePulled)).toBeNull();

    for (const impossibleStage of ["pulled", "project_files_settled"] as const) {
      const impossibleFailure = structuredClone(projection);
      impossibleFailure.stage = impossibleStage;
      impossibleFailure.receipt.publication_failures = [{ path: "site/index.html", reason: "publication_failed" }];
      impossibleFailure.receipt.publication_failures_count = 1;
      expect(parseTurnSettlementPublicReceipt(impossibleFailure)).toBeNull();
    }

    const completeWithFailedPublish = structuredClone(projection);
    completeWithFailedPublish.stage = "complete";
    completeWithFailedPublish.receipt.publication_failures = [
      { path: "site/index.html", reason: "publication_failed" },
    ];
    completeWithFailedPublish.receipt.publication_failures_count = 1;
    expect(parseTurnSettlementPublicReceipt(completeWithFailedPublish)).toEqual(completeWithFailedPublish);

    const duplicateFailurePath = structuredClone(projection);
    duplicateFailurePath.stage = "failed";
    duplicateFailurePath.receipt.publication_failures = [
      { path: "site/index.html", reason: "publication_failed" },
      { path: "site/index.html", reason: "publication_failed" },
    ];
    duplicateFailurePath.receipt.publication_failures_count = 2;
    expect(parseTurnSettlementPublicReceipt(duplicateFailurePath)).toBeNull();

    for (const unsafePath of [
      "/etc/passwd",
      "../private.txt",
      "nested/\u0001control.txt",
      "nested/\u0080control.txt",
      "nested/\u061ccontrol.txt",
      "nested/\u200econtrol.txt",
      "nested/\u200fcontrol.txt",
      "nested/\u2028control.txt",
      "nested/\u2029control.txt",
      "nested/\u202acontrol.txt",
      "nested/\u202econtrol.txt",
      "nested/\u2066control.txt",
      "nested/\u2069control.txt",
      "nested/\u206acontrol.txt",
      "nested/\u206fcontrol.txt",
      "nul\0path.txt",
    ]) {
      const unsafe = structuredClone(projection);
      unsafe.receipt.synced = { count: 1, paths: [unsafePath], paths_omitted_count: 0 };
      expect(parseTurnSettlementPublicReceipt(unsafe)).toBeNull();
    }

    const zeroCountSkip = structuredClone(projection);
    zeroCountSkip.receipt.skipped = [
      {
        source: "pull",
        reason: "save_incomplete",
        count: 0,
        count_certainty: "exact",
        paths: [],
        paths_omitted_count: 0,
      },
    ];
    expect(parseTurnSettlementPublicReceipt(zeroCountSkip)).toBeNull();
  });

  test("projects only bounded public receipt facts, never the durable manifest or failure messages", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "incomplete",
        manifestComplete: true,
        truncation: null,
        changedPaths: ["site/index.html"],
        deletedPaths: [],
        skipped: [{ reason: "oversized", count: 1, paths: ["video.mov"] }],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [{ path: "private-manifest-only.txt", deleted: false, kind: "file" }],
        syncedPaths: ["site/index.html"],
        updatedPaths: ["site/index.html"],
        deletedPaths: [],
        skipped: [],
      },
      publications: {
        status: "failed",
        artifacts: [
          {
            path: "site/index.html",
            status: "published",
            publishId: "publish-1",
            url: "https://example.test/site",
          },
        ],
        failures: [{ path: "site/index.html", message: "raw storage failure" }],
      },
    });

    const projected = toTurnSettlementNotice(row({ receipt }));
    expect(projected?.receipt).toEqual({
      published: [{ path: "site/index.html", url: "https://example.test/site" }],
      published_count: 1,
      published_omitted_count: 0,
      publication_failures: [{ path: "site/index.html", reason: "publication_failed" }],
      publication_failures_count: 1,
      publication_failures_omitted_count: 0,
      synced: { count: 1, paths: ["site/index.html"], paths_omitted_count: 0 },
      skipped: [
        {
          source: "pull",
          reason: "too_large",
          count: 1,
          count_certainty: "exact",
          paths: ["video.mov"],
          paths_omitted_count: 0,
        },
      ],
      loss: { certainty: "known", known_count: 1, known_paths: ["video.mov"], known_paths_omitted_count: 0 },
    });
    expect(JSON.stringify(projected)).not.toContain("private-manifest-only.txt");
    expect(JSON.stringify(projected)).not.toContain("raw storage failure");
  });

  test("bounds public path samples while preserving exact counts and skip facts", () => {
    const paths = Array.from({ length: 75 }, (_, index) => `generated/file-${String(index).padStart(2, "0")}.txt`);
    const sample = paths.slice(0, 20);
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "incomplete",
        manifestComplete: true,
        truncation: null,
        changedPaths: paths,
        deletedPaths: [],
        skipped: [{ reason: "oversized", count: 75, paths }],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: paths.map((path) => ({ path, deleted: false, kind: "file" as const })),
        syncedPaths: paths,
        updatedPaths: paths,
        deletedPaths: [],
        skipped: [{ reason: "unchanged", count: 1, paths: ["README.md"] }],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });

    const projected = toTurnSettlementNotice(row({ receipt }));
    expect(projected?.receipt?.synced).toEqual({ count: 75, paths: sample, paths_omitted_count: 55 });
    expect(projected?.receipt?.skipped).toEqual([
      {
        source: "pull",
        reason: "too_large",
        count: 75,
        count_certainty: "exact",
        paths: sample,
        paths_omitted_count: 55,
      },
      {
        source: "project_files",
        reason: "already_saved",
        count: 1,
        count_certainty: "exact",
        paths: ["README.md"],
        paths_omitted_count: 0,
      },
    ]);
    expect(projected?.receipt?.loss).toEqual({
      certainty: "known",
      known_count: 75,
      known_paths: sample,
      known_paths_omitted_count: 55,
    });
  });

  test("projects the exact combined public skip-group bound", () => {
    const perStage = TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT / 2;
    const pullSkipped = Array.from({ length: perStage }, (_, index) => ({
      reason: `pull-reason-${index}`,
      count: 1,
      paths: [`pull-${index}.txt`],
    }));
    const projectSkipped = Array.from({ length: perStage }, (_, index) => ({
      reason: `project-reason-${index}`,
      count: 1,
      paths: [`project-${index}.txt`],
    }));
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "incomplete",
        manifestComplete: true,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: pullSkipped,
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: projectSkipped,
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });

    const skipped = toTurnSettlementNotice(row({ receipt }))?.receipt?.skipped;
    expect(skipped).toHaveLength(TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT);
    expect(skipped?.filter((entry) => entry.source === "pull")).toHaveLength(perStage);
    expect(skipped?.filter((entry) => entry.source === "project_files")).toHaveLength(perStage);
  });

  test("maps internal and unknown durable skip reasons onto a closed public-safe contract", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "incomplete",
        manifestComplete: true,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [{ reason: "unexpected_runtime_detail", count: 1, paths: ["unavailable.txt"] }],
      },
      projectFiles: {
        status: "completed",
        mode: "failed",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [{ reason: "provider_internal", count: 1, paths: ["workspace-seed.json"] }],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });

    const projected = toTurnSettlementNotice(row({ receipt }));
    expect(projected?.receipt?.skipped).toEqual([
      {
        source: "pull",
        reason: "save_incomplete",
        count: 1,
        count_certainty: "exact",
        paths: ["unavailable.txt"],
        paths_omitted_count: 0,
      },
      {
        source: "project_files",
        reason: "not_required",
        count: 1,
        count_certainty: "exact",
        paths: ["workspace-seed.json"],
        paths_omitted_count: 0,
      },
    ]);
    expect(JSON.stringify(projected)).not.toContain("provider_internal");
    expect(JSON.stringify(projected)).not.toContain("unexpected_runtime_detail");
  });

  test("maps reachable non-loss skips to honest existing public reasons", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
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
        skipped: [
          { reason: "duplicate_content", count: 1, paths: ["copy.txt"] },
          { reason: "digest_match", count: 1, paths: ["same-digest.txt"] },
          { reason: "missing_project", count: 1, paths: [] },
        ],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });

    expect(toTurnSettlementNotice(row({ receipt }))?.receipt?.skipped).toEqual([
      {
        source: "project_files",
        reason: "already_saved",
        count: 1,
        count_certainty: "exact",
        paths: ["same-digest.txt"],
        paths_omitted_count: 0,
      },
      {
        source: "project_files",
        reason: "already_saved",
        count: 1,
        count_certainty: "exact",
        paths: ["copy.txt"],
        paths_omitted_count: 0,
      },
      {
        source: "project_files",
        reason: "not_required",
        count: 1,
        count_certainty: "exact",
        paths: [],
        paths_omitted_count: 0,
      },
    ]);
  });

  test("projects lower-bound path truth but omits operational counters from skipped paths", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "incomplete",
        manifestComplete: false,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [
          {
            reason: "transfer_failed",
            count: 2,
            countExact: false,
            paths: ["known-a.mov", "known-b.mov"],
          },
          { reason: "file_count_cap", count: 50, unit: "operations", paths: [] },
          { reason: "cleanup_failed", count: 1, unit: "operations", paths: [] },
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

    expect(toTurnSettlementNotice(row({ receipt }))?.receipt?.skipped).toEqual([
      {
        source: "pull",
        reason: "save_incomplete",
        count: 2,
        count_certainty: "lower_bound",
        paths: ["known-a.mov", "known-b.mov"],
        paths_omitted_count: 0,
      },
    ]);
  });

  test("keeps a v1 empty-path transfer failure public while hiding explicit operations", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "incomplete",
        manifestComplete: true,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [
          { reason: "transfer_failed", count: 2, paths: [] },
          { reason: "cleanup_failed", count: 1, unit: "operations", paths: [] },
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

    expect(toTurnSettlementNotice(row({ receipt }))?.receipt?.skipped).toEqual([
      {
        source: "pull",
        reason: "save_incomplete",
        count: 2,
        count_certainty: "exact",
        paths: [],
        paths_omitted_count: 0,
      },
    ]);
  });

  test("projects only published HTTPS URLs", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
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
      publications: {
        status: "completed",
        artifacts: [
          { path: "safe.html", status: "published", publishId: "publish-safe", url: "https://example.test/safe" },
        ],
        failures: [],
      },
    });

    // Force a failed state so the receipt is projected; a complete/no-loss
    // settled receipt intentionally stays silent.
    expect(toTurnSettlementNotice(row({ state: "settlement_failed", receipt }))?.receipt?.published).toEqual([
      { path: "safe.html", url: "https://example.test/safe" },
    ]);

    const invalid = structuredClone(receipt);
    const publication = invalid.publications.artifacts[0];
    if (!publication) throw new Error("settlement fixture publication missing");
    publication.url = "http://example.test/local";
    expect(toTurnSettlementNotice(row({ state: "settlement_failed", receipt: invalid }))?.receipt).toBeUndefined();
  });

  test("a recovered complete receipt with no loss stays silent", () => {
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "completed",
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
    expect(toTurnSettlementNotice(row({ state: "settled", resume_attempts: 1, receipt }))).toBeNull();
  });

  test("an archived complete receipt with no loss stays silent without rewriting archive state", () => {
    const receipt = buildWorkspaceSettlementReceipt({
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
        manifest: [{ path: "site/index.html", deleted: false, kind: "file" }],
        syncedPaths: ["site/index.html"],
        updatedPaths: ["site/index.html"],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "completed", artifacts: [], failures: [] },
    });
    expect(receipt).toMatchObject({ stage: "complete", loss: { certainty: "none" } });
    expect(toTurnSettlementNotice(row({ state: "archived", resume_attempts: 0, receipt }))).toBeNull();
  });

  test("the primary cause carries the phase and reason together", () => {
    expect(toTurnSettlementNotice(row())?.primary).toEqual({
      phase: "host_context_apply",
      reason: "host_apply_failed",
    });
  });

  test("a half-read primary cause degrades to no detail rather than a partial one", () => {
    expect(toTurnSettlementNotice(row({ reason: null }))?.primary).toBeNull();
    expect(toTurnSettlementNotice(row({ phase: null }))?.primary).toBeNull();
  });

  test("an unrecognized phase or reason never reaches the client", () => {
    expect(toTurnSettlementNotice(row({ phase: "host_context_teleport" }))?.primary).toBeNull();
    expect(toTurnSettlementNotice(row({ reason: "vibes" }))?.primary).toBeNull();
  });

  test("the replay refusal is carried as a secondary action with its count", () => {
    const notice = toTurnSettlementNotice(row({ secondary_action: "provider_replay_refused", secondary_count: 3 }));
    expect(notice?.secondary).toEqual({ action: "provider_replay_refused", count: 3 });
  });

  test("a secondary action that never happened is absent, not a zero count", () => {
    expect(
      toTurnSettlementNotice(row({ secondary_action: "provider_replay_refused", secondary_count: 0 }))?.secondary,
    ).toBeNull();
    expect(toTurnSettlementNotice(row())?.secondary).toBeNull();
  });

  test("an unrecognized secondary action is dropped", () => {
    expect(
      toTurnSettlementNotice(row({ secondary_action: "provider_billed_twice", secondary_count: 2 }))?.secondary,
    ).toBeNull();
  });

  test("a bigint count arriving as a string still projects", () => {
    expect(
      toTurnSettlementNotice(row({ secondary_action: "provider_replay_refused", secondary_count: "4" }))?.secondary,
    ).toEqual({ action: "provider_replay_refused", count: 4 });
    expect(toTurnSettlementNotice(row({ state: "settled", resume_attempts: "1" }))?.state).toBe("settled");
  });

  test("a support id that is not the opaque generated shape is dropped", () => {
    expect(toTurnSettlementNotice(row({ support_id: "/Users/designer/project" }))?.support_id).toBeNull();
    expect(toTurnSettlementNotice(row({ support_id: SUPPORT_ID }))?.support_id).toBe(SUPPORT_ID);
  });

  /**
   * The whole point of the structured projection: there is no field a raw path,
   * exception text, or provider-private string can travel in.
   */
  test("the projection carries no free text", () => {
    const notice = toTurnSettlementNotice(row({ message: "boom at /Users/designer/secret.fig" }));
    expect(JSON.stringify(notice)).not.toContain("secret.fig");
    expect(Object.keys(notice ?? {}).sort()).toEqual(["primary", "secondary", "state", "support_id"]);
  });
});
