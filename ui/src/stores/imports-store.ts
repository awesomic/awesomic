/**
 * Imports store — Feature 08, plan §F4.
 *
 * Tracks attached imports per task (or per draft, before a real task id
 * exists). The chip row in PromptBar / NewChatTypeCards reads from this
 * store via `chipsForKey`.
 *
 * Two storage tiers, both keyed by `taskId | "draft:<id>"`:
 *
 *   - `importsByKey`  — server-persisted ImportRow[] (real imports)
 *   - `stagedByKey`   — local-only StagedImport[] for chips attached
 *                       before a task exists
 *
 * Why staging: the canvas / project chat / recents composers all start
 * pre-task. Forcing the user to type a brief and submit before they can
 * attach an import is bad UX. Staging lets the user pick imports up
 * front; `commitStagedImports(fromKey, taskId)` POSTs each staged
 * import to the real task at submission time.
 *
 * **PR2 D5 — File-handle sidecar map** (`stagedFilesById`):
 *   Code folder bytes only land on disk via the 3-phase
 *   `/uploads/imports/:id/{init|<path>|complete}` flow, but the FS
 *   Access `File` handles aren't serialisable and can't live in zustand
 *   state (snapshots, persist, tests). They sit in a module-scope Map
 *   keyed by the staged chip's `localId`. Cleared on commit success or
 *   on `unstageImport`.
 *
 * **PR2 D5 — Eager upload for real-task code folders**:
 *   `attachAndUploadCodeFolder` POSTs the manifest, runs the 3-phase
 *   upload synchronously, and only resolves once status='ready'. The
 *   modal's submit handler awaits it before closing — so by the time
 *   the chip appears, the bytes are on disk. Eliminates the bytes/run
 *   race PR2-R2 v1 had to mitigate.
 *
 * **FM1 server-confirmed addImport:** when called against a real task,
 * `attachImport` awaits POST /imports and only commits the chip on 201;
 * on failure the chip never appears and a toast surfaces the error.
 *
 * **AGENTS.md gotchas honoured:**
 *   §4 #4: `EMPTY` array sentinel returned from selectors — never `|| []`.
 *   §4 #7: relative imports so `bun test` doesn't drop sibling tests
 *     when an `@/*` resolution flakes.
 */

import { useMemo } from "react";
import { toast } from "sonner";
import { create } from "zustand";
import { completeImportUpload, initImportUpload, uploadImportFile } from "../api/import-uploads";
import { type CreateImportInput, createImport, deleteImport, type ImportRow, listImports } from "../api/imports";
import { IMPORTS_POLL_INTERVAL_MS, IMPORTS_POLL_MAX_TICKS } from "../lib/imports-timing";
import { uuid } from "../utils/uuid";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

const EMPTY_ROWS: ImportRow[] = [];
const EMPTY_STAGED: StagedImport[] = [];
const EMPTY_CHIPS: ChipEntry[] = [];

/**
 * Sidecar map for File handles attached to staged code-folder chips.
 * Module-scope, NOT in zustand state — File objects don't survive a
 * JSON snapshot, would break the store's persist/test surface, and
 * carry references to disk handles we don't want exposed via selectors.
 *
 * Cleared by `unstageImport` and after a successful commit. A page
 * reload nukes the map; any staged manifest with no matching files
 * surfaces as a clean error at commit time rather than silently
 * uploading nothing.
 */
const stagedFilesById = new Map<string, File[]>();

/**
 * Object-URL previews for single-image chips, keyed by the chip id
 * (staged `localId` or the real `import.id`). Lets the chip render the
 * actual pasted/attached image instead of a generic type icon. Module-scope
 * for the same reasons as `stagedFilesById`; revoked at every spot that
 * drops the chip so blob URLs don't leak.
 */
const importPreviewUrls = new Map<string, string>();

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/");
}

/** Create + remember a preview URL when the chip is a single image file. */
function setPreviewIfImage(id: string, files: File[]): void {
  const file = files.length === 1 ? files[0] : undefined;
  if (!file || !isImageFile(file)) return;
  revokePreview(id);
  importPreviewUrls.set(id, URL.createObjectURL(file));
}

function revokePreview(id: string): void {
  const url = importPreviewUrls.get(id);
  if (url) {
    URL.revokeObjectURL(url);
    importPreviewUrls.delete(id);
  }
}

/** Read a chip's image preview URL (staged localId or real import id). */
export function getImportPreviewUrl(id: string): string | null {
  return importPreviewUrls.get(id) ?? null;
}

/** Code folder upload concurrency (D3). 4 parallel uploads is the soft default. */
const UPLOAD_CONCURRENCY = 4;

export function draftKey(draftId: string): string {
  return `draft:${draftId}`;
}

/** A locally-attached import that hasn't been persisted yet. */
export interface StagedImport {
  /** Synthetic local id; replaced by the server's import.id at commit time. */
  localId: string;
  input: CreateImportInput;
}

/** Discriminated union for chip rendering. */
export type ChipEntry = { kind: "real"; row: ImportRow } | { kind: "staged"; staged: StagedImport };

export interface AttachImportResult {
  kind: "real" | "staged";
  id: string;
}

export interface CodeFolderUploadResult {
  importId: string;
  uploadedFiles: number;
  failedFiles: { path: string; error: string }[];
}

interface ImportsStore {
  /** Real, server-persisted imports keyed by `taskId | "draft:<id>"`. */
  importsByKey: Record<string, ImportRow[]>;
  /** Local-only chips attached before a real task exists. */
  stagedByKey: Record<string, StagedImport[]>;
  /** import_id → in-flight (creating or deleting). Drives spinner state on chips. */
  inFlight: Record<string, true>;

  /**
   * One-shot read of the unified chip list for a key. Allocates a new
   * array on every call, so React components MUST go through
   * `useChipsForKey` (which memoises) instead of subscribing to this
   * method via a selector — see AGENTS.md § Conditional gotchas.
   */
  chipsForKey: (key: string) => ChipEntry[];

  /** Hydrate real imports from server. Replaces any local entries for `taskId`. */
  loadImports: (taskId: string) => Promise<void>;

  /**
   * Attach an import. Dispatches by key:
   *   - draft:* → stage locally (no server call). Returns kind: "staged".
   *   - real taskId → POST /imports, commit on 201. Returns kind: "real".
   * On server failure for real keys, chip never appears + toast surfaces.
   *
   * For file_folder imports, prefer `stageCodeFolder` (draft) /
   * `attachAndUploadCodeFolder` (real task) — those wire the byte upload
   * pipeline. `attachImport` for file_folder leaves the row in
   * `status='pending'` with no bytes on disk.
   */
  attachImport: (key: string, input: CreateImportInput) => Promise<AttachImportResult | null>;

  /**
   * Stage a code-folder chip for a draft key. Stores the manifest in
   * `stagedByKey` AND the File handles in the sidecar map. Bytes upload
   * later, inside `commitStagedImports`.
   */
  stageCodeFolder: (key: string, input: CreateImportInput, files: File[]) => AttachImportResult;

  /**
   * Real-task path: POST /imports → upload files → POST complete.
   * Modal awaits this and shows progress while it runs (D5 eager
   * upload). Resolves with per-file failure info; the row's status is
   * 'ready' on full success, 'failed' if any file failed.
   */
  attachAndUploadCodeFolder: (
    realTaskId: string,
    input: CreateImportInput,
    files: File[],
    options?: { onProgress?: (uploaded: number, total: number) => void; signal?: AbortSignal },
  ) => Promise<CodeFolderUploadResult | null>;

  /** Drop a staged chip locally. No server call. Clears the sidecar entry too. */
  unstageImport: (key: string, localId: string) => void;

  /** DELETE a real import server-side and remove it from the store. */
  removeImport: (key: string, importId: string) => Promise<void>;

  /**
   * Commit all staged imports under `fromKey` to the real `taskId` server-side.
   * For file_folder chips with files in the sidecar, ALSO drives the byte
   * upload (init → PUT bytes → complete) before resolving. Awaited by
   * PromptBar / NewChatTypeCards before run start, so bytes are
   * guaranteed on disk by the time the orchestrator reads them (D5).
   *
   * Returns counts so callers can surface partial-failure toasts.
   */
  commitStagedImports: (fromKey: string, taskId: string) => Promise<{ committed: number; failed: number }>;

  /**
   * Poll `listImports(taskId)` every 2 s for up to 15 ticks (D1) so any
   * `status='pending'` chips on the task transition to `ready` / `failed`
   * in the UI without a manual refresh. Cancellable via AbortSignal —
   * the F19 hook owns the controller so navigating away kills the poll.
   */
  pollPendingImports: (taskId: string, options?: { signal?: AbortSignal }) => Promise<void>;

  /**
   * Snapshot of chip statuses for a key. Drives PromptBar + NewChatTypeCards
   * pre-Send guard (Fix-A.4). Counts:
   *   - pending: real chips with `row.status === 'pending'` — uploads in
   *     flight or web grab capturing. Send must wait — the orchestrator's
   *     30 s wait window can rescue some of these but not under bad network.
   *   - failed: real chips with `row.status === 'failed'`. Send proceeds;
   *     the agent will see them in the IMPORTS UNAVAILABLE prompt block.
   *   - staged: chips not yet POSTed (pre-task drafts). Send commits them.
   *   - total: convenience sum.
   */
  getBlockingChipState: (key: string) => {
    pending: number;
    failed: number;
    staged: number;
    total: number;
  };

  /** Clear a key's chips (used when discarding a draft). */
  clearKey: (key: string) => void;
}

/** Pure merge — exported so the React hook + tests + non-React readers all share one implementation. */
function mergeChips(real: ImportRow[], staged: StagedImport[]): ChipEntry[] {
  if (real.length === 0 && staged.length === 0) return EMPTY_CHIPS;
  const entries: ChipEntry[] = [];
  for (const row of real) entries.push({ kind: "real", row });
  for (const s of staged) entries.push({ kind: "staged", staged: s });
  return entries;
}

/**
 * Run `tasks` with at most `limit` running concurrently, returning all
 * results in the same order. Failures don't short-circuit — the caller
 * inspects each result.
 */
async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let cursor = 0;
  async function next(): Promise<void> {
    const i = cursor++;
    if (i >= items.length) return;
    const item = items[i] as T;
    try {
      const value = await worker(item, i);
      results[i] = { status: "fulfilled", value };
    } catch (err) {
      results[i] = { status: "rejected", reason: err };
    }
    await next();
  }
  const launchers = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(launchers);
  return results;
}

/**
 * Drive a 3-phase upload: init → PUT bytes (parallel-of-D3) → complete.
 * Returns per-file failure details so the modal can highlight which
 * files went wrong. Caller marks the row 'failed' if any uploads failed.
 */
async function uploadCodeFolderBytes(
  importId: string,
  files: File[],
  manifestPaths: string[],
  options?: { onProgress?: (uploaded: number, total: number) => void; signal?: AbortSignal },
): Promise<{ uploadedFiles: number; failedFiles: { path: string; error: string }[] }> {
  await initImportUpload(importId);

  const total = files.length;
  let uploaded = 0;
  const failedFiles: { path: string; error: string }[] = [];

  const results = await runWithConcurrency(files, UPLOAD_CONCURRENCY, async (file, i) => {
    const path = manifestPaths[i] ?? file.name;
    if (options?.signal?.aborted) {
      throw new Error("upload aborted");
    }
    await uploadImportFile(importId, path, file, options?.signal ? { signal: options.signal } : undefined);
    uploaded += 1;
    options?.onProgress?.(uploaded, total);
  });

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r && r.status === "rejected") {
      const path = manifestPaths[i] ?? files[i]?.name ?? "?";
      const err = r.reason;
      failedFiles.push({ path, error: err instanceof Error ? err.message : String(err) });
    }
  }

  // Always call complete so the row settles (size_bytes from disk). If
  // some files failed, the row's size_bytes only reflects the successful
  // ones — that's fine, the agent sees what's on disk.
  await completeImportUpload(importId);

  return { uploadedFiles: uploaded, failedFiles };
}

// Single source of truth lives in `lib/imports-timing.ts` (Fix-D commit 23) —
// mirrors `worker-engine/src/imports/timing.ts`. The two halves drift
// loudly: each module asserts the `interval * ticks === waitMs` invariant
// at load time.
const POLL_INTERVAL_MS = IMPORTS_POLL_INTERVAL_MS;
const POLL_MAX_TICKS = IMPORTS_POLL_MAX_TICKS;

export const useImportsStore = create<ImportsStore>((set, get) => ({
  importsByKey: {},
  stagedByKey: {},
  inFlight: {},

  chipsForKey: (key) => mergeChips(get().importsByKey[key] ?? EMPTY_ROWS, get().stagedByKey[key] ?? EMPTY_STAGED),

  // Fix-A.4 — single read, no allocation, no React-subscription side-effects.
  // Components call this from inside a handler (handleSubmit) — never from
  // a render selector — so a fresh object each call is fine.
  getBlockingChipState: (key) => {
    const real = get().importsByKey[key] ?? EMPTY_ROWS;
    const staged = get().stagedByKey[key] ?? EMPTY_STAGED;
    let pending = 0;
    let failed = 0;
    for (const r of real) {
      if (r.status === "pending") pending += 1;
      else if (r.status === "failed") failed += 1;
    }
    return {
      pending,
      failed,
      staged: staged.length,
      total: real.length + staged.length,
    };
  },

  async loadImports(taskId) {
    try {
      const rows = await listImports(taskId);
      set((state) => ({
        importsByKey: { ...state.importsByKey, [taskId]: rows },
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to load imports";
      toast.error(msg);
    }
  },

  async attachImport(key, input) {
    if (key.startsWith("draft:")) {
      const localId = uuid();
      const staged: StagedImport = { localId, input };
      set((state) => {
        const existing = state.stagedByKey[key] ?? EMPTY_STAGED;
        return {
          stagedByKey: { ...state.stagedByKey, [key]: [staged, ...existing] },
        };
      });
      return { kind: "staged", id: localId };
    }
    try {
      const row = await createImport(input);
      set((state) => {
        const existing = state.importsByKey[key] ?? EMPTY_ROWS;
        if (existing.some((r) => r.id === row.id)) return state; // idempotent
        return {
          importsByKey: { ...state.importsByKey, [key]: [row, ...existing] },
        };
      });
      return { kind: "real", id: row.id };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to attach import";
      toast.error(msg);
      return null;
    }
  },

  stageCodeFolder(key, input, files) {
    const localId = uuid();
    const staged: StagedImport = { localId, input };
    stagedFilesById.set(localId, files);
    setPreviewIfImage(localId, files);
    set((state) => {
      const existing = state.stagedByKey[key] ?? EMPTY_STAGED;
      return {
        stagedByKey: { ...state.stagedByKey, [key]: [staged, ...existing] },
      };
    });
    return { kind: "staged", id: localId };
  },

  async attachAndUploadCodeFolder(realTaskId, input, files, options) {
    let row: ImportRow;
    try {
      row = await createImport({ ...input, taskId: realTaskId });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to attach folder";
      toast.error(msg);
      return null;
    }

    // Optimistically render the chip immediately (status='pending' from the
    // server) so the user sees progress, then drive the byte upload.
    set((state) => {
      const existing = state.importsByKey[realTaskId] ?? EMPTY_ROWS;
      if (existing.some((r) => r.id === row.id)) return state;
      return {
        importsByKey: { ...state.importsByKey, [realTaskId]: [row, ...existing] },
      };
    });
    setPreviewIfImage(row.id, files);

    const manifestPaths = (input.payload.files as { path: string }[] | undefined)?.map((f) => f.path) ?? [];

    let result: { uploadedFiles: number; failedFiles: { path: string; error: string }[] };
    try {
      result = await uploadCodeFolderBytes(row.id, files, manifestPaths, options);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Code folder upload failed";
      toast.error(msg);
      // Reload from server so the chip reflects whatever state the row
      // landed in (likely still pending → orphan sweep cleans up later).
      await get().loadImports(realTaskId);
      return null;
    }

    // Refresh the row from server — `complete` flipped status='ready'
    // and recomputed size_bytes. Don't trust local optimistic state.
    await get().loadImports(realTaskId);

    if (result.failedFiles.length > 0) {
      toast.error(
        `Couldn't upload ${result.failedFiles.length} file${result.failedFiles.length === 1 ? "" : "s"} — chip shows partial folder`,
      );
    }

    return {
      importId: row.id,
      uploadedFiles: result.uploadedFiles,
      failedFiles: result.failedFiles,
    };
  },

  unstageImport(key, localId) {
    stagedFilesById.delete(localId);
    revokePreview(localId);
    set((state) => {
      const existing = state.stagedByKey[key] ?? EMPTY_STAGED;
      if (existing.length === 0) return state;
      return {
        stagedByKey: { ...state.stagedByKey, [key]: existing.filter((s) => s.localId !== localId) },
      };
    });
  },

  async removeImport(key, importId) {
    // Optimistic removal — DELETE is idempotent server-side. Restore on
    // failure so the user sees their chip return rather than disappear
    // into a confused state.
    const snapshot = get().importsByKey[key] ?? EMPTY_ROWS;
    revokePreview(importId);
    set((state) => ({
      importsByKey: {
        ...state.importsByKey,
        [key]: (state.importsByKey[key] ?? EMPTY_ROWS).filter((r) => r.id !== importId),
      },
      inFlight: { ...state.inFlight, [importId]: true as const },
    }));
    try {
      await deleteImport(importId);
      set((state) => {
        const next = { ...state.inFlight };
        delete next[importId];
        return { inFlight: next };
      });
    } catch (err) {
      set((state) => {
        const next = { ...state.inFlight };
        delete next[importId];
        return {
          inFlight: next,
          importsByKey: { ...state.importsByKey, [key]: snapshot },
        };
      });
      const msg = err instanceof Error ? err.message : "Failed to remove import";
      toast.error(msg);
    }
  },

  async commitStagedImports(fromKey, taskId) {
    // Move any pre-existing real imports to the new key first (rare —
    // happens if loadImports populated the destination bucket before the
    // staged commit fires). Idempotent: same id is dropped if already
    // present under the destination.
    set((state) => {
      const fromReal = state.importsByKey[fromKey];
      if (!fromReal || fromReal.length === 0) return state;
      const dest = state.importsByKey[taskId] ?? EMPTY_ROWS;
      const seen = new Set(dest.map((r) => r.id));
      const merged = [...fromReal.filter((r) => !seen.has(r.id)), ...dest];
      const next = { ...state.importsByKey, [taskId]: merged };
      delete next[fromKey];
      return { importsByKey: next };
    });

    const staged = get().stagedByKey[fromKey] ?? EMPTY_STAGED;
    if (staged.length === 0) return { committed: 0, failed: 0 };

    // PR2 D5: code-folder commits drive the byte upload. Other types just
    // POST /imports with the manifest. Run sequentially per chip — each
    // chip's upload is parallel-of-4 internally — so a slow upload doesn't
    // block other chips' POSTs.
    const committedRows: ImportRow[] = [];
    const failedStaged: StagedImport[] = [];
    // Chips whose POST + complete ran but where some files failed to
    // upload — row may land `ready` (no size validation) or `failed`
    // (server demoted on size mismatch). We track this per-row so the
    // partial-upload signal doesn't double-count rows that the server
    // also reports as failed below.
    const partialUploadRowIds = new Set<string>();
    let partialUploadFailedFiles = 0;

    for (const stagedItem of staged) {
      try {
        if (stagedItem.input.type === "file_folder") {
          const files = stagedFilesById.get(stagedItem.localId) ?? [];
          if (files.length === 0) {
            // Page reload between stage and commit; manifest is here but
            // bytes aren't. Surface as failed so user can retry, don't
            // create a half-empty row server-side. Drop the (empty) sidecar
            // entry too — the lifecycle contract at the top of this file is
            // "stagedFilesById tracks ONLY staged chips that own bytes".
            stagedFilesById.delete(stagedItem.localId);
            failedStaged.push(stagedItem);
            continue;
          }
          const row = await createImport({ ...stagedItem.input, taskId });
          const manifestPaths =
            (stagedItem.input.payload.files as { path: string }[] | undefined)?.map((f) => f.path) ?? [];
          const uploadResult = await uploadCodeFolderBytes(row.id, files, manifestPaths);
          stagedFilesById.delete(stagedItem.localId);
          revokePreview(stagedItem.localId);
          committedRows.push(row);
          if (uploadResult.failedFiles.length > 0) {
            // Manifest-vs-disk mismatch: the row may have landed `ready`
            // OR `failed` (server demotes on size mismatch since
            // 1c5785bb). Surface to the post-commit guard so generation
            // warns or blocks instead of launching on partial bytes.
            partialUploadRowIds.add(row.id);
            partialUploadFailedFiles += uploadResult.failedFiles.length;
          }
        } else {
          const row = await createImport({ ...stagedItem.input, taskId });
          committedRows.push(row);
        }
      } catch {
        // Drop the sidecar so we don't leak File handles past the failed
        // chip's retry — user has to re-pick the folder anyway.
        stagedFilesById.delete(stagedItem.localId);
        failedStaged.push(stagedItem);
      }
    }

    // Refresh from server so committed rows reflect their post-/complete
    // status. The refreshed status is authoritative: `/complete` may
    // demote a row to 'failed' when manifest-vs-disk size mismatches
    // (Codex review #6, 2026-05-06).
    let refreshedRows: ImportRow[] | null = null;
    if (committedRows.length > 0) {
      try {
        const fresh = await listImports(taskId);
        if (Array.isArray(fresh)) {
          refreshedRows = fresh;
          set((state) => ({ importsByKey: { ...state.importsByKey, [taskId]: fresh } }));
        }
      } catch {
        // Best-effort refresh — fall back to client-side signals below.
      }
    }

    // Settle each committed row as `ready` or `notReady` (failed +
    // missing). Server status wins; if refresh failed, fall back to the
    // partial-upload signal as a conservative heuristic.
    let readyCount = 0;
    let notReadyCount = 0;
    if (refreshedRows !== null) {
      const refreshedById = new Map(refreshedRows.map((r) => [r.id, r]));
      for (const row of committedRows) {
        const fresh = refreshedById.get(row.id);
        if (fresh && fresh.status === "ready" && !partialUploadRowIds.has(row.id)) {
          readyCount += 1;
        } else {
          notReadyCount += 1;
        }
      }
    } else {
      // Refresh unavailable — count rows without partial uploads as ready.
      for (const row of committedRows) {
        if (partialUploadRowIds.has(row.id)) notReadyCount += 1;
        else readyCount += 1;
      }
    }

    set((state) => {
      const dest = state.importsByKey[taskId] ?? EMPTY_ROWS;
      const seen = new Set(dest.map((r) => r.id));
      const newReal = [...committedRows.filter((r) => !seen.has(r.id)), ...dest];
      const nextImports = { ...state.importsByKey, [taskId]: newReal };
      const nextStaged = { ...state.stagedByKey };
      // Drop the fromKey bucket; any failed staged moves under the destination
      // so the user can see + retry rather than losing them silently.
      delete nextStaged[fromKey];
      if (failedStaged.length > 0) {
        const existingFailed = nextStaged[taskId] ?? EMPTY_STAGED;
        nextStaged[taskId] = [...failedStaged, ...existingFailed];
      }
      return { importsByKey: nextImports, stagedByKey: nextStaged };
    });

    if (failedStaged.length > 0) {
      toast.error(
        `Couldn't attach ${failedStaged.length} import${failedStaged.length === 1 ? "" : "s"}; click ✕ on the failed chip${failedStaged.length === 1 ? "" : "s"} and retry`,
      );
    }
    if (partialUploadFailedFiles > 0) {
      const noun = partialUploadFailedFiles === 1 ? "file" : "files";
      toast.error(`${partialUploadFailedFiles} ${noun} couldn't upload — chip shows partial folder`);
    }

    // committed = rows the server settled as `ready` (and the client
    // saw all bytes upload). failed = createImport throws (failedStaged)
    // + rows whose server status is not `ready` OR client saw partial
    // upload. Per-import counting (not per-file) — the post-commit guard
    // policy is per-chip.
    return { committed: readyCount, failed: failedStaged.length + notReadyCount };
  },

  async pollPendingImports(taskId, options) {
    const signal = options?.signal;
    for (let tick = 0; tick < POLL_MAX_TICKS; tick++) {
      if (signal?.aborted) return;
      // Check if any chip on this task is still pending. If none, exit.
      const rows = get().importsByKey[taskId] ?? EMPTY_ROWS;
      const hasPending = rows.some((r) => r.status === "pending");
      if (!hasPending && tick > 0) return;

      // Wait, then re-fetch. Wait BEFORE the first poll to give the
      // pipeline a beat to start; web grab capture is ~5-15s typically.
      await sleep(POLL_INTERVAL_MS, signal);
      if (signal?.aborted) return;

      try {
        const fresh = await listImports(taskId);
        set((state) => ({ importsByKey: { ...state.importsByKey, [taskId]: fresh } }));
      } catch {
        // Transient network — try again next tick. The hook's caller
        // doesn't surface poll errors as toasts since the chip itself is
        // visible feedback for "still pending."
      }
    }
  },

  clearKey(key) {
    set((state) => {
      const hasReal = key in state.importsByKey;
      const hasStaged = key in state.stagedByKey;
      if (!hasReal && !hasStaged) return state;
      // Drop sidecar entries for any staged chips under this key.
      for (const s of state.stagedByKey[key] ?? EMPTY_STAGED) {
        stagedFilesById.delete(s.localId);
        revokePreview(s.localId);
      }
      const nextImports = { ...state.importsByKey };
      const nextStaged = { ...state.stagedByKey };
      delete nextImports[key];
      delete nextStaged[key];
      return { importsByKey: nextImports, stagedByKey: nextStaged };
    });
  },
}));

registerAuthenticatedStateReset("imports-store", () => {
  stagedFilesById.clear();
  for (const id of [...importPreviewUrls.keys()]) revokePreview(id);
  useImportsStore.setState({ importsByKey: {}, stagedByKey: {}, inFlight: {} });
});

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    function cleanup() {
      signal?.removeEventListener("abort", onAbort);
    }
    function onAbort() {
      clearTimeout(timer);
      cleanup();
      resolve();
    }
    signal?.addEventListener("abort", onAbort);
  });
}

/**
 * Test-only: peek into the sidecar map. NOT exported as part of the
 * store interface; keeps the file's surface narrow for production
 * callers but lets the suite assert lifecycle invariants.
 */
export function __getStagedFilesForTest(localId: string): File[] | undefined {
  return stagedFilesById.get(localId);
}

/**
 * Subscribe to the unified chip list for a key.
 *
 * AGENTS.md § Conditional gotchas: a Zustand selector that allocates a new array on every
 * call causes an infinite re-render loop — the new reference is always
 * !== the previous one, so React re-renders forever. We select the source
 * arrays directly (their refs are stable across renders thanks to the
 * `?? EMPTY_*` sentinels) and `useMemo` the merged list so the output
 * reference only changes when an underlying array mutates.
 *
 * Components MUST use this hook; calling `useImportsStore(s => s.chipsForKey(key))`
 * brings the loop straight back.
 */
export function useChipsForKey(taskKey: string): ChipEntry[] {
  const real = useImportsStore((s) => s.importsByKey[taskKey] ?? EMPTY_ROWS);
  const staged = useImportsStore((s) => s.stagedByKey[taskKey] ?? EMPTY_STAGED);
  return useMemo(() => mergeChips(real, staged), [real, staged]);
}
