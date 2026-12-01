/**
 * Mirror a committed project-file/folder move onto the task workspace
 * filesystem.
 *
 * Row moves alone diverge from the workspace tree: sync is path-keyed, so a
 * file left on disk at its pre-move path gets re-inserted as a duplicate row
 * while the moved row's new path looks deleted. Both MCP project-files
 * variants call this after the durable move commits so the next sync projects
 * the move instead of reverting it. Best-effort by design: the durable state
 * is already committed, so a failed rename is reported, never thrown.
 */

import { existsSync, renameSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";

export interface WorkspaceMoveMirrorItem {
  fromPath: string;
  toPath: string;
  /** Carried through from `movedPaths` so callers can compensate per file. */
  fileId?: string;
  fromParentFolderId?: string | null;
}

export interface WorkspaceMoveMirrorOutcome extends WorkspaceMoveMirrorItem {
  status: "moved" | "skipped";
  reason?: string;
}

/**
 * A missing workspace source is benign (upload-origin files never materialize
 * on disk; nothing is left behind for sync to resurrect). Every other skip
 * leaves the old path on disk, so the durable move must be compensated.
 */
export function isBenignMirrorOutcome(outcome: WorkspaceMoveMirrorOutcome): boolean {
  return outcome.status === "moved" || outcome.reason === "missing_source";
}

export async function mirrorMovesInWorkspace(
  cwdPath: string,
  items: readonly WorkspaceMoveMirrorItem[],
): Promise<WorkspaceMoveMirrorOutcome[]> {
  const root = resolve(cwdPath);
  const outcomes: WorkspaceMoveMirrorOutcome[] = [];
  for (const item of items) {
    const from = safeWorkspacePath(root, item.fromPath);
    const to = safeWorkspacePath(root, item.toPath);
    if (!from || !to) {
      outcomes.push({ ...item, status: "skipped", reason: "unsafe_path" });
      continue;
    }
    if (!existsSync(from)) {
      outcomes.push({ ...item, status: "skipped", reason: "missing_source" });
      continue;
    }
    if (existsSync(to)) {
      outcomes.push({ ...item, status: "skipped", reason: "destination_exists" });
      continue;
    }
    try {
      await mkdir(dirname(to), { recursive: true });
      renameSync(from, to);
      outcomes.push({ ...item, status: "moved" });
    } catch (error) {
      outcomes.push({ ...item, status: "skipped", reason: String(error) });
    }
  }
  return outcomes;
}

/** Parse `movedPaths` out of an untrusted broker/tool result body. */
export function workspaceMoveMirrorItemsFromResult(raw: unknown): WorkspaceMoveMirrorItem[] {
  if (!raw || typeof raw !== "object") return [];
  const movedPaths = (raw as Record<string, unknown>).movedPaths;
  if (!Array.isArray(movedPaths)) return [];
  return movedPaths.flatMap((item): WorkspaceMoveMirrorItem[] => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    if (typeof row.fromPath !== "string" || typeof row.toPath !== "string") return [];
    return [
      {
        fromPath: row.fromPath,
        toPath: row.toPath,
        ...(typeof row.fileId === "string" ? { fileId: row.fileId } : {}),
        ...(typeof row.fromParentFolderId === "string" || row.fromParentFolderId === null
          ? { fromParentFolderId: row.fromParentFolderId }
          : {}),
      },
    ];
  });
}

function safeWorkspacePath(root: string, relPath: string): string | null {
  const trimmed = relPath.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (!trimmed) return null;
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.some((part) => part === "." || part === ".." || part.includes("\0") || part.startsWith("."))) return null;
  const abs = resolve(root, parts.join("/"));
  const rel = relative(root, abs);
  if (rel === "" || rel.startsWith("..") || rel.startsWith("/")) return null;
  return abs;
}
