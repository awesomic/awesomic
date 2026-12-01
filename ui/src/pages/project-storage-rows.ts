import type { ProjectStorageUsage } from "@/api/project-storage";
import { parseGeneratedFilePath } from "@/components/project/generated-file-tree";

/** Where a row opens in Files: a folder (null = the project root), or one file. */
export type StorageRowTarget =
  | { kind: "folder"; folderId: string | null }
  | { kind: "file"; fileId: string; folderId: string | null; virtualPath: string[] };

export interface StorageRow {
  key: string;
  label: string;
  bytes: number;
  fileCount: number;
  /** Share of the project's current file bytes, 0–100. */
  percent: number;
  /** Absent when the row is a sum that has no single place to open. */
  target?: StorageRowTarget;
}

export interface StorageDiskSummary {
  usedBytes: number;
  capacityBytes: number | null;
  /** Share of the disk's capacity in use, 0–100; null while the capacity is unknown. */
  capacityPercent: number | null;
  /** Bytes on the disk beyond what Files holds: paths the ignore list keeps out of Files. */
  outsideFilesBytes: number;
  /**
   * Shares of the bar, 0–100: what Files holds, and the rest. The bar is the
   * whole disk when its capacity is known, so the two add up to capacityPercent;
   * until then it is the used space alone.
   */
  filesPercent: number;
  outsideFilesPercent: number;
  measuredAt: string;
}

/** Labels for the closed `project_files.kind` set; an unknown kind shows its raw name. */
const KIND_LABELS: Record<string, string> = {
  file: "Files",
  generated_artifact: "Made by agents",
  video: "Videos",
  link: "Links",
  design_md: "Design docs",
};

function share(bytes: number, total: number): number {
  return total > 0 ? (bytes / total) * 100 : 0;
}

/** One row per top-level folder, largest first, then the summed remainder. */
export function storageFolderRows(usage: ProjectStorageUsage): StorageRow[] {
  const rows: StorageRow[] = usage.byFolder.map((folder) => ({
    key: folder.folderId ?? "root",
    label: folder.folderId === null ? "Top level (not in a folder)" : (folder.name ?? "Untitled folder"),
    bytes: folder.bytes,
    fileCount: folder.fileCount,
    percent: share(folder.bytes, usage.totalBytes),
    target: { kind: "folder" as const, folderId: folder.folderId },
  }));
  if (usage.other.fileCount > 0) {
    rows.push({
      key: "other",
      label: "Other folders",
      bytes: usage.other.bytes,
      fileCount: usage.other.fileCount,
      percent: share(usage.other.bytes, usage.totalBytes),
    });
  }
  return rows;
}

export function storageKindRows(usage: ProjectStorageUsage): StorageRow[] {
  return usage.byKind.map((group) => ({
    key: group.kind,
    label: KIND_LABELS[group.kind] ?? group.kind,
    bytes: group.bytes,
    fileCount: group.fileCount,
    percent: share(group.bytes, usage.totalBytes),
  }));
}

/**
 * The biggest files, each opening itself in Files. A name may carry a virtual
 * path ("a/b.png"), read exactly as Files reads it; a name Files shows whole
 * stays whole.
 */
export function storageLargestFileRows(usage: ProjectStorageUsage): StorageRow[] {
  return usage.largestFiles.map((file) => {
    const segments = parseGeneratedFilePath(file.name) ?? [file.name];
    return {
      key: file.id,
      label: segments.at(-1) ?? file.name,
      bytes: file.sizeBytes,
      fileCount: 1,
      percent: share(file.sizeBytes, usage.totalBytes),
      target: { kind: "file", fileId: file.id, folderId: file.parentFolderId, virtualPath: segments.slice(0, -1) },
    };
  });
}

/**
 * The project computer's disk next to Files. Files is a subset of the disk, so
 * whatever the disk holds beyond Files is what the ignore list keeps out. A
 * disk not yet filled from Files can be smaller than Files; then nothing is
 * outside it and Files is all of the used space.
 */
export function storageDiskSummary(usage: ProjectStorageUsage): StorageDiskSummary | null {
  if (!usage.disk) return null;
  const { usedBytes, capacityBytes, measuredAt } = usage.disk;
  const filesOnDisk = Math.min(usage.totalBytes, usedBytes);
  const outsideFilesBytes = usedBytes - filesOnDisk;
  const barBytes = capacityBytes ? Math.max(capacityBytes, usedBytes) : usedBytes;
  return {
    usedBytes,
    capacityBytes,
    capacityPercent: capacityBytes ? Math.min(100, share(usedBytes, capacityBytes)) : null,
    outsideFilesBytes,
    filesPercent: share(filesOnDisk, barBytes),
    outsideFilesPercent: share(outsideFilesBytes, barBytes),
    measuredAt,
  };
}

/**
 * One row per `somic.runtime.json` ignore entry that holds space, as a share
 * of the used space on the disk. These paths are not in Files, so the rows open nothing.
 */
export function storageIgnoredRows(usage: ProjectStorageUsage): StorageRow[] {
  const disk = usage.disk;
  if (!disk?.ignored) return [];
  return disk.ignored.entries
    .filter((item) => item.bytes > 0)
    .map((item) => ({
      key: `ignored:${item.entry}`,
      label: item.entry,
      bytes: item.bytes,
      fileCount: 0,
      percent: Math.min(100, share(item.bytes, disk.usedBytes)),
    }));
}

export function fileCountLabel(count: number): string {
  return count === 1 ? "1 file" : `${count.toLocaleString("en-US")} files`;
}
