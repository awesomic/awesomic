/**
 * useImportPicker — direct OS-picker attach flow for the composer "+" menu.
 *
 * Replaces the old two-step SingleFileModal / CodeFolderModal windows. The
 * menu item opens the system file / folder picker immediately (within the
 * user gesture); the picked bytes run through the same validation
 * (`classifyFileForUpload` + 20 MB cap) and upload pipeline
 * (`stageCodeFolder` for drafts / `attachAndUploadCodeFolder` for real
 * tasks) the modals used. The chip shows progress + failure states exactly
 * as before.
 *
 * Pure helpers (payload builder + folder eligibility) are exported for the
 * sibling unit test — matches the logic-only test style in this directory.
 */

import { type ChangeEvent, useCallback, useRef } from "react";
import { toast } from "sonner";
import type { CreateImportInput } from "../../api/imports";
import { classifyFileForUpload } from "../../lib/file-type-policy";
import { formatBytes } from "../../lib/imports-helpers";
import { useImportsStore } from "../../stores/imports-store";

export const CAP_BYTES = 20 * 1024 * 1024;

export interface PickedFile {
  /** Path relative to the picked root, slash-separated. */
  path: string;
  size: number;
  file: File;
}

/** Build a `file_folder` manifest from an already-eligible picked file list. */
export function buildCodeFolderImport(
  importKey: string,
  picked: PickedFile[],
  rootLabel: string,
): { input: CreateImportInput | null; reason: "empty" | "over_cap" | null } {
  if (picked.length === 0) return { input: null, reason: "empty" };
  const sizeBytes = picked.reduce((sum, p) => sum + p.size, 0);
  if (sizeBytes > CAP_BYTES) return { input: null, reason: "over_cap" };
  return {
    input: {
      taskId: importKey,
      type: "file_folder",
      label: rootLabel,
      payload: { files: picked.map((p) => ({ path: p.path, size: p.size })) },
      sizeBytes,
    },
    reason: null,
  };
}

/** Probe the FS Access API so the folder picker prefers the native dialog. */
export function isFsAccessSupported(): boolean {
  if (typeof window === "undefined") return false;
  return typeof (window as Window & { showDirectoryPicker?: unknown }).showDirectoryPicker === "function";
}

/**
 * Normalise a `<input webkitdirectory>` FileList into relative-path rows.
 * `webkitRelativePath` is "<root>/foo/bar.ts" — strip the picked-root prefix
 * so the manifest path mirrors the FS Access walk.
 */
export function normalizeInputFiles(files: FileList): PickedFile[] {
  return Array.from(files).map((f) => {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
    return { path: rel.replace(/^[^/]+\//, ""), size: f.size, file: f };
  });
}

/**
 * Drop unsupported / dangerous types, then trim to the byte cap. Returns the
 * surviving files (all attached, no per-file ticking), a count of
 * policy-dropped files, and whether the cap truncated the selection.
 */
export function selectEligibleFiles(rows: PickedFile[]): {
  picked: PickedFile[];
  dropped: number;
  truncated: boolean;
} {
  let dropped = 0;
  let running = 0;
  let truncated = false;
  const picked: PickedFile[] = [];
  for (const row of rows) {
    if (!classifyFileForUpload(row.path).ok) {
      dropped += 1;
      continue;
    }
    if (running + row.size > CAP_BYTES) {
      truncated = true;
      continue;
    }
    running += row.size;
    picked.push(row);
  }
  return { picked, dropped, truncated };
}

/** Derive a folder label from the first picked file's relative path. */
function rootLabelFromInput(files: FileList): string {
  const rel = (files[0] as (File & { webkitRelativePath?: string }) | undefined)?.webkitRelativePath ?? "";
  return rel.split("/")[0] || "code";
}

export interface ImportPicker {
  codeFolderInputRef: React.RefObject<HTMLInputElement | null>;
  /** Trigger the folder OS picker (FS Access, webkitdirectory fallback). */
  pickCodeFolder: () => void;
  onCodeFolderInputChange: (event: ChangeEvent<HTMLInputElement>) => void;
}

export function useImportPicker(importKey: string): ImportPicker {
  const codeFolderInputRef = useRef<HTMLInputElement | null>(null);
  const stageCodeFolder = useImportsStore((s) => s.stageCodeFolder);
  const attachAndUploadCodeFolder = useImportsStore((s) => s.attachAndUploadCodeFolder);
  const isDraft = importKey.startsWith("draft:");

  const attachInput = useCallback(
    (input: CreateImportInput, files: File[]) => {
      if (isDraft) {
        stageCodeFolder(importKey, input, files);
        return;
      }
      void attachAndUploadCodeFolder(importKey, input, files);
    },
    [importKey, isDraft, stageCodeFolder, attachAndUploadCodeFolder],
  );

  const attachPickedFolder = useCallback(
    (rows: PickedFile[], rootLabel: string) => {
      const { picked, dropped, truncated } = selectEligibleFiles(rows);
      if (picked.length === 0) {
        toast.info(
          dropped > 0
            ? "No supported files in that folder — executables, archives, media, fonts and spreadsheets are skipped."
            : "That folder is empty.",
        );
        return;
      }
      const { input, reason } = buildCodeFolderImport(importKey, picked, rootLabel);
      if (!input) {
        if (reason === "over_cap") toast.error(`Folder exceeds the ${formatBytes(CAP_BYTES)} cap.`);
        return;
      }
      attachInput(
        input,
        picked.map((p) => p.file),
      );
      if (dropped > 0 || truncated) {
        toast.info(
          truncated
            ? `Some files were skipped — folder exceeds the ${formatBytes(CAP_BYTES)} cap.`
            : `${dropped} unsupported file${dropped === 1 ? "" : "s"} skipped.`,
        );
      }
    },
    [importKey, attachInput],
  );

  const pickCodeFolder = useCallback(() => {
    if (!isFsAccessSupported()) {
      codeFolderInputRef.current?.click();
      return;
    }
    // `showDirectoryPicker()` requires transient activation — it is invoked
    // synchronously here (the await comes after), so the user gesture from
    // the menu click still counts.
    const picker = (
      window as unknown as { showDirectoryPicker: () => Promise<FileSystemDirectoryHandle> }
    ).showDirectoryPicker();
    void picker
      .then(async (handle) => {
        const { walkDirectoryHandle } = await import("../../lib/imports-helpers");
        const result = await walkDirectoryHandle(handle, { capBytes: CAP_BYTES });
        attachPickedFolder(
          result.files.map((f) => ({ path: f.path, size: f.size, file: f.file })),
          handle.name,
        );
      })
      .catch((err: unknown) => {
        // User-cancelled picker is a normal flow, not an error.
        if (err instanceof Error && err.name === "AbortError") return;
        toast.error(err instanceof Error ? err.message : "Failed to read folder");
      });
  }, [attachPickedFolder]);

  const onCodeFolderInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = event.target.files;
      const rootLabel = files && files.length > 0 ? rootLabelFromInput(files) : "code";
      const rows = files ? normalizeInputFiles(files) : [];
      event.target.value = "";
      if (rows.length > 0) attachPickedFolder(rows, rootLabel);
    },
    [attachPickedFolder],
  );

  return {
    codeFolderInputRef,
    pickCodeFolder,
    onCodeFolderInputChange,
  };
}
