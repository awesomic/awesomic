import { afterEach, describe, expect, test } from "bun:test";
import type { PgPool } from "../../db/pool.ts";
import { configureProbedDriveWrite } from "../../project-files/__tests__/drive-write-probe.ts";
import { configureDriveWriteThrough } from "../../project-files/drive-write-through.ts";
import type { StorageDriver } from "../../storage/driver.ts";
import { sanitizeVideoExportFileStem, syncVideoExportToProjectFiles } from "../export-files-sync.ts";

interface FakeOpts {
  linked: boolean;
  existingFileId?: string | null;
  putThrows?: boolean;
}

function makeDeps(opts: FakeOpts) {
  const clientSql: string[] = [];
  const putKeys: string[] = [];
  const client = {
    query: async (sql: string) => {
      clientSql.push(sql);
      return { rows: [] };
    },
    release: () => {},
  };
  const pool = {
    // Reads now run on the pool (outside the metadata-only transaction).
    query: async (sql: string) => {
      if (sql.includes("FROM video_projects vp")) {
        return opts.linked
          ? { rows: [{ project_id: "11111111-1111-1111-1111-111111111111", team_id: "t1", title: "My Reel" }] }
          : { rows: [] };
      }
      if (sql.includes("upload_idempotency_key")) {
        return {
          rows: opts.existingFileId
            ? [{ id: opts.existingFileId, name: "My Reel.mp4", parent_folder_id: null, metadata: {} }]
            : [],
        };
      }
      if (sql.includes("COALESCE(MAX(version_number)")) {
        return { rows: [{ next: opts.existingFileId ? 2 : 1 }] };
      }
      return { rows: [] };
    },
    connect: async () => client,
  };
  const driver = {
    put: async (key: string) => {
      putKeys.push(key);
      if (opts.putThrows) throw new Error("storage down");
      return { etag: "etag123" };
    },
  };
  return {
    deps: { pool: pool as unknown as PgPool, driver: driver as unknown as StorageDriver },
    clientSql,
    putKeys,
  };
}

const input = {
  videoProjectId: "22222222-2222-2222-2222-222222222222",
  bytes: new Uint8Array([1, 2, 3, 4]).buffer,
  sizeBytes: 4,
  mimeType: "video/mp4",
};

describe("sanitizeVideoExportFileStem", () => {
  test("strips path separators and collapses whitespace", () => {
    expect(sanitizeVideoExportFileStem("  a/b\\c   d  ")).toBe("a b c d");
  });

  test("falls back to a default when the title is empty", () => {
    expect(sanitizeVideoExportFileStem("   ")).toBe("Video export");
  });
});

describe("syncVideoExportToProjectFiles", () => {
  test("skips mirroring (no storage write) when the video project has no linked Files project", async () => {
    const { deps, putKeys } = makeDeps({ linked: false });
    const res = await syncVideoExportToProjectFiles(deps, input);
    expect(res.registered).toBe(false);
    expect(res.reason).toBe("no linked Files project");
    expect(putKeys).toHaveLength(0);
  });

  test("inserts a new video project_files row + first version on first export", async () => {
    const { deps, clientSql, putKeys } = makeDeps({ linked: true, existingFileId: null });
    const res = await syncVideoExportToProjectFiles(deps, input);
    expect(res.registered).toBe(true);
    expect(res.projectId).toBe("11111111-1111-1111-1111-111111111111");
    expect(putKeys).toHaveLength(1);
    expect(clientSql.some((s) => s.includes("INSERT INTO project_files"))).toBe(true);
    expect(clientSql.some((s) => s.includes("INSERT INTO project_file_versions"))).toBe(true);
    expect(clientSql.some((s) => s.includes("COMMIT"))).toBe(true);
    expect(clientSql.some((s) => s.includes("ROLLBACK"))).toBe(false);
  });

  test("re-export updates the existing entry (idempotent) instead of inserting a duplicate", async () => {
    const { deps, clientSql } = makeDeps({ linked: true, existingFileId: "existing-file-id" });
    const res = await syncVideoExportToProjectFiles(deps, input);
    expect(res.registered).toBe(true);
    expect(res.fileId).toBe("existing-file-id");
    // The user's own name for the file stays: only the bytes move on.
    expect(clientSql.some((s) => s.includes("UPDATE project_files") && s.includes("SET mime_type"))).toBe(true);
    expect(clientSql.some((s) => s.includes("SET name"))).toBe(false);
    expect(clientSql.some((s) => s.includes("INSERT INTO project_files"))).toBe(false);
  });

  test("fails open (no throw) when storage upload errors, and never opens a transaction", async () => {
    const { deps, clientSql, putKeys } = makeDeps({ linked: true, existingFileId: null, putThrows: true });
    const res = await syncVideoExportToProjectFiles(deps, input);
    expect(res.registered).toBe(false);
    expect(res.reason).toBe("files sync error");
    expect(putKeys).toHaveLength(1); // upload was attempted…
    // …before any transaction: since the upload is outside BEGIN, a storage
    // failure means no pooled connection is ever held across the network call.
    expect(clientSql).toHaveLength(0);
  });

  test("uploads to storage before opening the write transaction (no network call inside BEGIN…COMMIT)", async () => {
    const { deps, clientSql, putKeys } = makeDeps({ linked: true, existingFileId: null });
    await syncVideoExportToProjectFiles(deps, input);
    expect(putKeys).toHaveLength(1);
    // The client (transaction) only ever runs BEGIN + writes + COMMIT — the
    // reads and the driver.put happen on the pool before BEGIN.
    expect(clientSql[0]).toBe("BEGIN");
    expect(clientSql.some((s) => s.includes("SELECT id FROM project_files"))).toBe(false);
  });
});

describe("syncVideoExportToProjectFiles on a project VM", () => {
  const PROJECT = "11111111-1111-1111-1111-111111111111";
  const OWED_MARK_SQL = "jsonb_build_object($2::text, skipped.version_id::text)";
  afterEach(() => configureDriveWriteThrough(null));

  test("an awake VM gets the export on its Drive, opened without waking it", async () => {
    const { fake } = configureProbedDriveWrite(() => false);
    const { deps, clientSql } = makeDeps({ linked: true, existingFileId: null });
    const res = await syncVideoExportToProjectFiles(deps, input);
    expect(res.registered).toBe(true);
    expect(fake.state.openInputs[0]?.ifAwake).toBe(true);
    expect(fake.paths(PROJECT).filter((path) => path.endsWith(".mp4"))).toHaveLength(1);
    expect(clientSql.some((sql) => sql.includes(OWED_MARK_SQL))).toBe(false);
  });

  test("a sleeping VM is never woken: the export is saved and owed to the Drive", async () => {
    const { fake } = configureProbedDriveWrite(() => false);
    fake.state.unavailable = true;
    const { deps, clientSql } = makeDeps({ linked: true, existingFileId: null });
    const res = await syncVideoExportToProjectFiles(deps, input);
    expect(res.registered).toBe(true);
    expect(fake.paths(PROJECT)).toEqual([]);
    expect(clientSql.filter((sql) => sql.includes(OWED_MARK_SQL))).toHaveLength(1);
    expect(clientSql.indexOf(clientSql.find((sql) => sql.includes(OWED_MARK_SQL)) ?? "")).toBeLessThan(
      clientSql.indexOf("COMMIT"),
    );
  });

  test("an awake VM whose Drive write fails still saves the export, owed to the Drive", async () => {
    const { fake } = configureProbedDriveWrite(() => false);
    fake.state.runAsApp = async () => ({ exitCode: 1, stdout: "", stderr: "stream failed" });
    const { deps, clientSql } = makeDeps({ linked: true, existingFileId: null });
    const res = await syncVideoExportToProjectFiles(deps, input);
    expect(res.registered).toBe(true);
    expect(clientSql.filter((sql) => sql.includes(OWED_MARK_SQL))).toHaveLength(1);
  });
});
