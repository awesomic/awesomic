import { describe, expect, test } from "bun:test";
import type { ProjectStorageUsage } from "@/api/project-storage";
import {
  fileCountLabel,
  storageDiskSummary,
  storageFolderRows,
  storageIgnoredRows,
  storageKindRows,
  storageLargestFileRows,
} from "./project-storage-rows";

const usage: ProjectStorageUsage = {
  totalBytes: 1_000,
  fileCount: 7,
  versionHistoryBytes: 0,
  versionCount: 0,
  byKind: [
    { kind: "file", bytes: 700, fileCount: 5 },
    { kind: "generated_artifact", bytes: 250, fileCount: 1 },
    { kind: "future_kind", bytes: 50, fileCount: 1 },
  ],
  byFolder: [
    { folderId: "f-1", name: "assets", bytes: 600, fileCount: 3 },
    { folderId: null, name: null, bytes: 300, fileCount: 2 },
  ],
  other: { bytes: 100, fileCount: 2 },
  largestFiles: [
    { id: "file-1", name: "renders/hero.png", parentFolderId: "f-1", sizeBytes: 500 },
    { id: "file-2", name: "notes.md", parentFolderId: null, sizeBytes: 100 },
    { id: "file-3", name: "a//b.png", parentFolderId: null, sizeBytes: 10 },
  ],
  disk: null,
};

describe("storageFolderRows", () => {
  test("labels root files, keeps server order, and appends the remainder", () => {
    expect(storageFolderRows(usage)).toEqual([
      {
        key: "f-1",
        label: "assets",
        bytes: 600,
        fileCount: 3,
        percent: 60,
        target: { kind: "folder", folderId: "f-1" },
      },
      {
        key: "root",
        label: "Top level (not in a folder)",
        bytes: 300,
        fileCount: 2,
        percent: 30,
        target: { kind: "folder", folderId: null },
      },
      { key: "other", label: "Other folders", bytes: 100, fileCount: 2, percent: 10 },
    ]);
  });

  test("omits an empty remainder and never divides by zero", () => {
    const empty = { ...usage, totalBytes: 0, byFolder: [{ folderId: "f", name: "a", bytes: 0, fileCount: 1 }] };
    expect(storageFolderRows({ ...empty, other: { bytes: 0, fileCount: 0 } })).toEqual([
      { key: "f", label: "a", bytes: 0, fileCount: 1, percent: 0, target: { kind: "folder", folderId: "f" } },
    ]);
  });
});

describe("storageKindRows", () => {
  test("names known kinds and shows an unknown kind as sent", () => {
    expect(storageKindRows(usage).map((row) => [row.label, row.percent])).toEqual([
      ["Files", 70],
      ["Made by agents", 25],
      ["future_kind", 5],
    ]);
  });
});

describe("fileCountLabel", () => {
  test.each([
    [1, "1 file"],
    [0, "0 files"],
    [12345, "12,345 files"],
  ])("%i → %s", (count, label) => {
    expect(fileCountLabel(count)).toBe(label);
  });
});

describe("storageLargestFileRows", () => {
  test("labels each file by its own name and opens it where Files shows it", () => {
    expect(storageLargestFileRows(usage)).toEqual([
      {
        key: "file-1",
        label: "hero.png",
        bytes: 500,
        fileCount: 1,
        percent: 50,
        target: { kind: "file", fileId: "file-1", folderId: "f-1", virtualPath: ["renders"] },
      },
      {
        key: "file-2",
        label: "notes.md",
        bytes: 100,
        fileCount: 1,
        percent: 10,
        target: { kind: "file", fileId: "file-2", folderId: null, virtualPath: [] },
      },
      {
        key: "file-3",
        label: "a//b.png",
        bytes: 10,
        fileCount: 1,
        percent: 1,
        target: { kind: "file", fileId: "file-3", folderId: null, virtualPath: [] },
      },
    ]);
  });
});

// User job: a 29 GB project must not read as 2.5 GB just because most of its
// disk is kept out of Files.
describe("storageDiskSummary", () => {
  test("is null until the project computer has reported its disk", () => {
    expect(storageDiskSummary(usage)).toBeNull();
  });

  test("splits the disk into Files and what the ignore list keeps out, as shares of the whole disk", () => {
    const disk = { usedBytes: 4_000, capacityBytes: 16_000, measuredAt: "2026-10-16T05:00:00.000Z", ignored: null };
    expect(storageDiskSummary({ ...usage, disk })).toEqual({
      usedBytes: 4_000,
      capacityBytes: 16_000,
      capacityPercent: 25,
      outsideFilesBytes: 3_000,
      filesPercent: 6.25,
      outsideFilesPercent: 18.75,
      measuredAt: "2026-10-16T05:00:00.000Z",
    });
  });

  // User job: a 1.3 MB project on a 1 TB disk reported "under 1% full" under a
  // bar drawn 95% full, and its owner read that as the disk running out.
  test("draws a nearly empty disk as a nearly empty bar", () => {
    const filesBytes = 1_300_000;
    const disk = {
      usedBytes: filesBytes + 67_000,
      capacityBytes: 1_007 * 1024 ** 3,
      measuredAt: "2026-10-19T12:00:00.000Z",
      ignored: null,
    };
    const summary = storageDiskSummary({ ...usage, totalBytes: filesBytes, disk });
    expect(summary?.filesPercent).toBeLessThan(0.01);
    expect(summary?.outsideFilesPercent).toBeLessThan(0.01);
    expect((summary?.filesPercent ?? 0) + (summary?.outsideFilesPercent ?? 0)).toBeCloseTo(
      summary?.capacityPercent ?? -1,
      10,
    );
  });

  test("never draws more than a full bar when the disk reports more used than its capacity", () => {
    const disk = { usedBytes: 20_000, capacityBytes: 16_000, measuredAt: "2026-10-16T05:00:00.000Z", ignored: null };
    expect(storageDiskSummary({ ...usage, disk })).toMatchObject({
      capacityPercent: 100,
      filesPercent: 5,
      outsideFilesPercent: 95,
    });
  });

  test("never reports negative space when Files is bigger than the disk, nor a percent of an unknown size", () => {
    const disk = { usedBytes: 400, capacityBytes: null, measuredAt: "2026-10-16T05:00:00.000Z", ignored: null };
    expect(storageDiskSummary({ ...usage, disk })).toMatchObject({
      capacityPercent: null,
      outsideFilesBytes: 0,
      filesPercent: 100,
      outsideFilesPercent: 0,
    });
  });
});

describe("storageIgnoredRows", () => {
  test("lists only ignore entries that hold space, as a share of the used space, opening nothing", () => {
    const disk = {
      usedBytes: 10_000,
      capacityBytes: null,
      measuredAt: "2026-10-16T05:00:00.000Z",
      ignored: {
        measuredAt: "2026-10-16T05:00:00.000Z",
        entries: [
          { entry: ".awesomic/", bytes: 7_500 },
          { entry: "*.log", bytes: 0 },
        ],
      },
    };
    expect(storageIgnoredRows({ ...usage, disk })).toEqual([
      { key: "ignored:.awesomic/", label: ".awesomic/", bytes: 7_500, fileCount: 0, percent: 75 },
    ]);
  });

  test("is empty before the first measurement", () => {
    expect(storageIgnoredRows(usage)).toEqual([]);
  });
});
