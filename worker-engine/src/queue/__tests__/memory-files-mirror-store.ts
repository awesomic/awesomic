import { createHash, randomUUID } from "node:crypto";
import type { FilesMirrorRow, FilesMirrorStore } from "../turn-workspace-export.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** In-memory Files store with the same compare-and-set rules as the real one. */
export function memoryStore() {
  const rows = new Map<string, FilesMirrorRow & { bytes?: Uint8Array; deleted: boolean }>();
  const versions = new Map<string, string[]>();
  const hooks = { beforeWrite: async (_path: string) => {} };
  const put = (path: string, bytes: Uint8Array | null, size = bytes?.length ?? 0, mirroredFromUid?: number) => {
    const prior = rows.get(path);
    const fileId = prior?.fileId ?? randomUUID();
    if (bytes) versions.set(fileId, [...(versions.get(fileId) ?? []), sha(bytes)]);
    rows.set(path, {
      fileId,
      path,
      versionId: randomUUID(),
      sizeBytes: size,
      checksum: bytes ? sha(bytes) : null,
      seen: prior?.seen ?? null,
      stale: prior?.stale ?? false,
      deleted: false,
      ...(bytes ? { bytes } : {}),
      ...(mirroredFromUid === undefined ? {} : { mirroredFromUid }),
    });
  };
  const byId = (fileId: string) => [...rows.values()].find((row) => row.fileId === fileId);
  const store: FilesMirrorStore = {
    async listLiveRows(_projectId, scope) {
      return [...rows.values()]
        .filter((row) => !row.deleted)
        .filter(
          (row) => scope.kind === "project" || scope.paths.some((p) => row.path === p || row.path.startsWith(`${p}/`)),
        )
        .map((row) => ({ ...row }));
    },
    async listVersionChecksums(_projectId, fileIds) {
      return new Map(fileIds.map((fileId) => [fileId, [...(versions.get(fileId) ?? [])]]));
    },
    async writeVersion({ path, bytes, expectedVersionId, ownerUid }) {
      await hooks.beforeWrite(path);
      const live = rows.get(path);
      const current = live && !live.deleted ? live.versionId : null;
      if (current !== expectedVersionId) return "conflict";
      if (live?.checksum === sha(bytes) && !live.deleted) return "unchanged";
      put(path, bytes, bytes.length, ownerUid);
      return "written";
    },
    async trash({ fileId, path, expectedVersionId }) {
      const row = byId(fileId);
      if (!row || row.deleted || row.versionId !== expectedVersionId || row.path !== path) return "conflict";
      row.deleted = true;
      return "trashed";
    },
    async renameRow({ fileId, expectedVersionId, path }) {
      const row = byId(fileId);
      if (!row || row.deleted || row.versionId !== expectedVersionId) return "conflict";
      rows.delete(row.path);
      rows.set(path, { ...row, path });
      return "renamed";
    },
    async renameToFreeName({ fileId, expectedVersionId, path, to }) {
      const row = byId(fileId);
      if (!row || row.deleted || row.versionId !== expectedVersionId || row.path !== path) return "conflict";
      if ([...rows.values()].some((other) => !other.deleted && other.path.toLowerCase() === to.toLowerCase())) {
        return "taken";
      }
      rows.delete(row.path);
      rows.set(to, { ...row, path: to });
      return "renamed";
    },
    async recordOverCap({ fileId, expectedVersionId, seen, stale }) {
      const row = byId(fileId);
      if (!row || row.deleted || row.versionId !== expectedVersionId) return "conflict";
      row.seen = seen;
      row.stale = stale;
      return "recorded";
    },
  };
  return { store, rows, put, hooks };
}
