/**
 * Internal types shared across the code-folder-extract sub-extractors.
 *
 * Each sub-extractor is a pure function `(files: ScannedFile[]) => Subset`.
 * The orchestrator (`./index.ts`) does the file I/O once and passes the
 * scanned snapshot to all extractors so a slow / failing read never
 * happens inside extractor logic.
 */

import type { CodeFolderFileCategory } from "@/shared/types/code-folder-design-tokens.ts";

/**
 * One scanned file. `body` is null when the file was binary, oversize,
 * or unreadable — the extractor still sees the path + category in the
 * catalog but skips body-driven extraction.
 */
export interface ScannedFile {
  path: string;
  size_bytes: number;
  category: CodeFolderFileCategory;
  body: string | null;
}

/** Maximum bytes per file the orchestrator opens. Tuned for source files. */
export const MAX_SCAN_BYTES_PER_FILE = 2 * 1024 * 1024; // 2 MB

/** Hard wall-clock budget for the entire extraction pipeline. */
export const EXTRACT_TIMEOUT_MS = 5_000;

/** Per-file regex match cap to bound work on adversarial inputs. */
export const MAX_MATCHES_PER_FILE = 100;
