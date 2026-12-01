/**
 * Bulk file archive route — pure helpers plus handler behaviour against a fake
 * pool.
 *
 * The fake pool matches on SQL fragments, and the archive's folder-expansion
 * query starts with `WITH RECURSIVE folder_paths`, so a matcher keyed on a
 * `SELECT … FROM project_files` prefix would miss it and hand back `[]` — the
 * suite would then pass on an empty archive while proving nothing. Two things
 * stop that here: every unmatched statement throws instead of returning no
 * rows, and the tests that depend on expansion assert the expansion query
 * actually ran.
 *
 * What a fake pool cannot prove is the recursion itself. That lives in
 * `files-archive.db.test.ts` against real Postgres.
 */

import { describe, expect, test } from "bun:test";
import JSZip from "jszip";
import type { StorageDriver } from "../../../storage/index.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import {
  ARCHIVE_MAX_BODY_BYTES,
  ARCHIVE_MAX_FILES,
  ARCHIVE_MAX_SELECTION_IDS,
  ARCHIVE_MAX_TOTAL_BYTES,
  type ArchiveCandidateRow,
  archiveEntryCompression,
  archiveFileName,
  archiveSizeLimitMessage,
  assignArchiveEntryNames,
  classifyArchiveRow,
  createFilesArchiveRoutes,
  formatSkippedManifest,
  sanitizeArchiveEntryName,
} from "../files-archive.ts";

const PROJECT_ID = "3f0a1b2c-4d5e-4f60-8a71-b2c3d4e5f607";
const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";

const CTX: AuthContext = {
  userId: USER_ID,
  email: "designer@awesomic.test",
  name: "Designer",
  userRole: "user",
  sessionToken: "token",
  teamId: TEAM_ID,
  teamName: "Team",
  teamRole: "owner",
};

function fileRow(overrides: Partial<ArchiveCandidateRow> & { id: string }): ArchiveCandidateRow {
  return {
    name: "file.txt",
    parent_folder_id: null,
    metadata: null,
    kind: "file",
    mime_type: "text/plain",
    size_bytes: 10,
    storage_path: `projects/${PROJECT_ID}/${overrides.id}`,
    storage_backend: "local",
    upload_status: "active",
    updated_at: "2026-02-03T10:00:00.000Z",
    ...overrides,
  };
}

interface PoolFixture {
  projectName?: string | null;
  selectedFiles?: ArchiveCandidateRow[];
  existingFolderIds?: string[];
  expandedFiles?: ArchiveCandidateRow[];
  folderPaths?: { id: string; path: string }[];
  /** Paths of every live folder in the selected subtrees. */
  selectedFolderTree?: string[];
}

interface QueryCall {
  sql: string;
  params: unknown[];
}

/**
 * Fake pool covering the project-access middleware and every statement the
 * archive handler issues. An unmatched statement is a hard error — a silent
 * `{ rows: [] }` is exactly how a stale matcher passes on an empty set.
 */
function createArchivePool(fixture: PoolFixture) {
  const calls: QueryCall[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });

    // ── project-access middleware
    if (sql.includes("FROM projects") && sql.includes("visibility, default_access")) {
      return {
        rows: [
          {
            id: PROJECT_ID,
            team_id: TEAM_ID,
            status: "active",
            visibility: "private",
            default_access: "edit",
            created_by: USER_ID,
          },
        ],
      };
    }
    if (sql.includes("FROM project_collaborators")) return { rows: [] };
    if (sql.includes("FROM tasks")) return { rows: [{ exists: false }] };

    // ── archive. Order matters: both recursive statements also mention
    // `project_folders`, so the distinctive fragments are checked first.
    if (sql.includes("AS folder_path")) {
      return { rows: (fixture.selectedFolderTree ?? []).map((folder_path) => ({ folder_path })) };
    }
    if (sql.includes("fp.ancestry && $2::uuid[]")) return { rows: fixture.expandedFiles ?? [] };
    if (sql.includes("SELECT id::text, path FROM folder_paths")) return { rows: fixture.folderPaths ?? [] };
    if (!sql.includes("WITH RECURSIVE") && sql.includes("FROM project_folders")) {
      return { rows: (fixture.existingFolderIds ?? []).map((id) => ({ id })) };
    }
    if (sql.includes("pf.id = ANY($2::uuid[])")) return { rows: fixture.selectedFiles ?? [] };
    if (sql.includes("SELECT name FROM projects")) return { rows: [{ name: fixture.projectName ?? "Acme Rebrand" }] };

    throw new Error(`fake pool has no matcher for: ${sql.replace(/\s+/g, " ").slice(0, 160)}`);
  };
  return { pool: { query } as never, calls };
}

/** `objects` maps storage_path to the object's bytes as text. `sized` lists the
 *  keys `head` can size — the catalog-less rows the archive has to probe. */
function storageOf(
  objects: Record<string, string>,
  failing: ReadonlySet<string> = new Set(),
  sized: ReadonlySet<string> = new Set(),
): StorageDriver {
  return {
    kind: "local",
    put: async () => ({ etag: "etag" }),
    getStream: async (key: string) => {
      if (failing.has(key)) throw new Error("storage unavailable");
      const body = objects[key];
      if (body === undefined) throw new Error(`missing object ${key}`);
      return new Response(body).body as ReadableStream;
    },
    head: async (key: string) =>
      sized.has(key) && objects[key] !== undefined
        ? { size: Buffer.byteLength(objects[key] as string), etag: "etag", contentType: "application/octet-stream" }
        : null,
    delete: async () => {},
    copy: async () => {},
  };
}

/** A body the route must judge before parsing, so it cannot go through `JSON.stringify`. */
function rawArchiveRequest(body: string): Request {
  return new Request(`http://worker.test/projects/${PROJECT_ID}/files/archive`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

function archiveRequest(body: unknown): Request {
  return new Request(`http://worker.test/projects/${PROJECT_ID}/files/archive`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** How many times the folder-expansion statement actually reached the pool. */
function expansionQueryCount(calls: readonly QueryCall[]): number {
  return calls.filter((call) => !call.sql.includes("AS folder_path") && call.sql.includes("fp.ancestry && $2::uuid[]"))
    .length;
}

/** File entries only — JSZip also materialises an entry per directory. */
function fileEntryNames(zip: JSZip): string[] {
  return Object.values(zip.files)
    .filter((entry) => !entry.dir)
    .map((entry) => entry.name)
    .sort();
}

// ────────────────────────────────────────────────────────────────────
// Pure helpers
// ────────────────────────────────────────────────────────────────────

describe("sanitizeArchiveEntryName", () => {
  test("keeps a nested project-relative path as-is", () => {
    expect(sanitizeArchiveEntryName("Design/Assets/logo.png")).toBe("Design/Assets/logo.png");
  });

  test("strips a leading slash so the entry is archive-relative", () => {
    expect(sanitizeArchiveEntryName("/Design/logo.png")).toBe("Design/logo.png");
  });

  test("a `..` segment cannot escape the archive root", () => {
    expect(sanitizeArchiveEntryName("../../etc/passwd")).toBe("__/__/etc/passwd");
    expect(sanitizeArchiveEntryName("Design/../../../secrets.env")).toBe("Design/__/__/__/secrets.env");
    expect(sanitizeArchiveEntryName("..")).toBe("__");
  });

  test("normalises backslashes, empty segments and `.`", () => {
    expect(sanitizeArchiveEntryName("Design\\Assets\\\\logo.png")).toBe("Design/Assets/logo.png");
    expect(sanitizeArchiveEntryName("Design/./logo.png")).toBe("Design/logo.png");
  });

  test("falls back to a usable name when nothing survives", () => {
    expect(sanitizeArchiveEntryName("/")).toBe("file");
    expect(sanitizeArchiveEntryName("")).toBe("file");
  });
});

describe("assignArchiveEntryNames", () => {
  test("suffixes a repeated path before the extension", () => {
    const names = assignArchiveEntryNames([
      { id: "b", path: "Design/logo.png" },
      { id: "a", path: "Design/logo.png" },
    ]);
    expect(names.get("a")).toBe("Design/logo.png");
    expect(names.get("b")).toBe("Design/logo (2).png");
  });

  test("is stable regardless of input order", () => {
    const forward = assignArchiveEntryNames([
      { id: "a", path: "logo.png" },
      { id: "b", path: "logo.png" },
      { id: "c", path: "logo.png" },
    ]);
    const reversed = assignArchiveEntryNames([
      { id: "c", path: "logo.png" },
      { id: "b", path: "logo.png" },
      { id: "a", path: "logo.png" },
    ]);
    expect([...forward.entries()].sort()).toEqual([...reversed.entries()].sort());
    expect(forward.get("a")).toBe("logo.png");
    expect(forward.get("b")).toBe("logo (2).png");
    expect(forward.get("c")).toBe("logo (3).png");
  });

  test("an extensionless name gets the suffix at the end", () => {
    const names = assignArchiveEntryNames([
      { id: "a", path: "README" },
      { id: "b", path: "README" },
    ]);
    expect(names.get("b")).toBe("README (2)");
  });

  test("a dot in a directory name is not mistaken for an extension", () => {
    const names = assignArchiveEntryNames([
      { id: "a", path: "v1.2/README" },
      { id: "b", path: "v1.2/README" },
    ]);
    expect(names.get("b")).toBe("v1.2/README (2)");
  });
});

describe("archiveEntryCompression", () => {
  test("stores already-compressed payloads", () => {
    expect(archiveEntryCompression("image/png")).toBe("STORE");
    expect(archiveEntryCompression("video/mp4")).toBe("STORE");
    expect(archiveEntryCompression("audio/mpeg")).toBe("STORE");
    expect(archiveEntryCompression("application/pdf")).toBe("STORE");
    expect(archiveEntryCompression("application/zip")).toBe("STORE");
  });

  test("deflates text, and SVG despite its image/ prefix", () => {
    expect(archiveEntryCompression("image/svg+xml")).toBe("DEFLATE");
    expect(archiveEntryCompression("text/markdown")).toBe("DEFLATE");
    expect(archiveEntryCompression("application/json")).toBe("DEFLATE");
    expect(archiveEntryCompression(null)).toBe("DEFLATE");
  });

  test("ignores charset parameters and case", () => {
    expect(archiveEntryCompression("IMAGE/PNG")).toBe("STORE");
    expect(archiveEntryCompression("text/html; charset=utf-8")).toBe("DEFLATE");
  });
});

describe("archiveFileName", () => {
  test("uses the project name", () => {
    expect(archiveFileName("Acme Rebrand")).toBe("Acme Rebrand-files.zip");
  });

  test("falls back when the name is missing or blank after trimming", () => {
    expect(archiveFileName(null)).toBe("project-files.zip");
    expect(archiveFileName("   ")).toBe("project-files.zip");
  });

  test("neutralises path separators in the project name", () => {
    expect(archiveFileName("a/b\\c")).toBe("a b c-files.zip");
  });
});

describe("classifyArchiveRow", () => {
  test("admits an active row with a finite size", () => {
    expect(classifyArchiveRow(fileRow({ id: "1", size_bytes: "4096" }))).toEqual({ readable: true, size: 4096 });
  });

  test("skips a row whose upload never finished", () => {
    expect(classifyArchiveRow(fileRow({ id: "1", upload_status: "pending" }))).toEqual({
      readable: false,
      reason: "upload not finished",
    });
  });

  test("skips a row with no stored bytes, such as a link", () => {
    expect(classifyArchiveRow(fileRow({ id: "1", kind: "link", storage_path: null }))).toEqual({
      readable: false,
      reason: "no stored bytes",
    });
  });

  test("refuses to size an uncoercible BIGINT as zero", () => {
    expect(classifyArchiveRow(fileRow({ id: "1", size_bytes: "not-a-number" }))).toEqual({
      readable: false,
      reason: "unknown size",
    });
    expect(classifyArchiveRow(fileRow({ id: "1", size_bytes: null }))).toEqual({
      readable: false,
      reason: "unknown size",
    });
  });
});

describe("archiveSizeLimitMessage", () => {
  test("names both the selection size and the cap in MB, as a sentence", () => {
    const message = archiveSizeLimitMessage(412 * 1024 * 1024, ARCHIVE_MAX_TOTAL_BYTES);
    expect(message).toContain("412");
    expect(message).toContain("250");
    expect(message).toContain("MB");
    // `ui/src/api/error-message.ts` humanises a single-token value into a label,
    // so the reason only survives if the message contains whitespace.
    expect(message).toMatch(/\s/);
  });
});

describe("formatSkippedManifest", () => {
  test("lists one `<path> — <reason>` per line, sorted", () => {
    const text = formatSkippedManifest([
      { path: "b.txt", reason: "read failed" },
      { path: "a.txt", reason: "no stored bytes" },
    ]);
    expect(text).toContain("a.txt — no stored bytes");
    expect(text).toContain("b.txt — read failed");
    expect(text.indexOf("a.txt")).toBeLessThan(text.indexOf("b.txt"));
  });
});

// ────────────────────────────────────────────────────────────────────
// Handler
// ────────────────────────────────────────────────────────────────────

describe("POST /projects/:projectId/files/archive", () => {
  test("returns a real archive whose entries round-trip", async () => {
    const fileId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const key = `projects/${PROJECT_ID}/${fileId}`;
    const content = "# Brand\n\nPrimary: #101010\n";
    const { pool } = createArchivePool({
      selectedFiles: [fileRow({ id: fileId, name: "brand.md", mime_type: "text/markdown", storage_path: key })],
    });
    const routes = createFilesArchiveRoutes(pool, storageOf({ [key]: content }));

    const res = await routes.archive(archiveRequest({ file_ids: [fileId] }), CTX);

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(res.headers.get("X-Archive-File-Count")).toBe("1");
    expect(res.headers.get("X-Archive-Skipped-Count")).toBe("0");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Disposition")).toBe(
      `attachment; filename*=UTF-8''${encodeURIComponent("Acme Rebrand-files.zip")}`,
    );

    const zip = await JSZip.loadAsync(await res.arrayBuffer());
    expect(fileEntryNames(zip)).toEqual(["brand.md"]);
    expect(await zip.file("brand.md")?.async("string")).toBe(content);
  });

  test("keeps a selected folder's nesting in the entry names", async () => {
    const folderId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
    const nestedId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
    const key = `projects/${PROJECT_ID}/${nestedId}`;
    const { pool, calls } = createArchivePool({
      existingFolderIds: [folderId],
      expandedFiles: [
        fileRow({
          id: nestedId,
          name: "logo.png",
          mime_type: "image/png",
          parent_folder_id: folderId,
          storage_path: key,
        }),
      ],
      folderPaths: [{ id: folderId, path: "Design/Assets" }],
    });
    const routes = createFilesArchiveRoutes(pool, storageOf({ [key]: "PNGDATA" }));

    const res = await routes.archive(archiveRequest({ folder_ids: [folderId] }), CTX);

    expect(res.status).toBe(200);
    // Guards the fake pool itself: if the matcher ever stops recognising the
    // recursive statement, this is 0 and the empty archive below is explained.
    expect(expansionQueryCount(calls)).toBe(1);
    const zip = await JSZip.loadAsync(await res.arrayBuffer());
    expect(fileEntryNames(zip)).toEqual(["Design/Assets/logo.png"]);
    expect(await zip.file("Design/Assets/logo.png")?.async("string")).toBe("PNGDATA");
  });

  test("a file id outside this project 404s and contributes nothing", async () => {
    const foreignId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
    // The fixture returns no row for it — exactly what the project-scoped
    // WHERE clause does for another project's file.
    const { pool } = createArchivePool({ selectedFiles: [] });
    const routes = createFilesArchiveRoutes(pool, storageOf({}));

    const res = await routes.archive(archiveRequest({ file_ids: [foreignId] }), CTX).catch((err: unknown) => err);

    expect(res).toMatchObject({ statusCode: 404, code: "NOT_FOUND" });
  });

  test("a malformed body is refused at the request-integrity boundary", async () => {
    const { pool } = createArchivePool({ selectedFiles: [] });
    const routes = createFilesArchiveRoutes(pool, storageOf({}));

    const res = await routes.archive(rawArchiveRequest("{not json"), CTX).catch((err: unknown) => err);

    expect(res).toMatchObject({ statusCode: 400 });
  });

  test("a body over the derived cap is refused before it is parsed", async () => {
    const { pool } = createArchivePool({ selectedFiles: [] });
    const routes = createFilesArchiveRoutes(pool, storageOf({}));
    // Valid JSON, and valid UUIDs — only its size is wrong, so nothing but the
    // cap can reject it.
    const oversized = JSON.stringify({
      file_ids: Array.from({ length: ARCHIVE_MAX_SELECTION_IDS * 4 }, () => "dddddddd-dddd-4ddd-8ddd-ddddddddddd1"),
    });
    expect(oversized.length).toBeGreaterThan(ARCHIVE_MAX_BODY_BYTES);

    const res = await routes.archive(rawArchiveRequest(oversized), CTX).catch((err: unknown) => err);

    expect(res).toMatchObject({ statusCode: 413, code: "PAYLOAD_TOO_LARGE" });
  });

  test("a JSON array is not a selection", async () => {
    const { pool } = createArchivePool({ selectedFiles: [] });
    const routes = createFilesArchiveRoutes(pool, storageOf({}));

    const res = await routes.archive(rawArchiveRequest("[]"), CTX).catch((err: unknown) => err);

    expect(res).toMatchObject({ statusCode: 400 });
  });

  test("skipped rows are counted in the header and named in _skipped.txt", async () => {
    const okId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
    const linkId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd2";
    const pendingId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd3";
    const brokenId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd4";
    const okKey = `projects/${PROJECT_ID}/${okId}`;
    const brokenKey = `projects/${PROJECT_ID}/${brokenId}`;
    const { pool } = createArchivePool({
      selectedFiles: [
        fileRow({ id: okId, name: "notes.md", storage_path: okKey }),
        fileRow({ id: linkId, name: "figma-link", kind: "link", storage_path: null }),
        fileRow({ id: pendingId, name: "half.psd", upload_status: "pending" }),
        fileRow({ id: brokenId, name: "gone.png", storage_path: brokenKey }),
      ],
    });
    const routes = createFilesArchiveRoutes(pool, storageOf({ [okKey]: "notes" }, new Set([brokenKey])));

    const res = await routes.archive(archiveRequest({ file_ids: [okId, linkId, pendingId, brokenId] }), CTX);

    expect(res.status).toBe(200);
    expect(res.headers.get("X-Archive-File-Count")).toBe("1");
    expect(res.headers.get("X-Archive-Skipped-Count")).toBe("3");

    const zip = await JSZip.loadAsync(await res.arrayBuffer());
    expect(fileEntryNames(zip)).toEqual(["_skipped.txt", "notes.md"]);
    const manifest = (await zip.file("_skipped.txt")?.async("string")) ?? "";
    expect(manifest).toContain("figma-link — no stored bytes");
    expect(manifest).toContain("half.psd — upload not finished");
    expect(manifest).toContain("gone.png — read failed");
  });

  test("a generated artifact with no catalog size is sized from the object, not dropped", async () => {
    // `generated_artifact` rows are written with `size_bytes = NULL`. Before the
    // object was probed they failed the byte-cap admission and every bulk
    // download silently excluded the one kind of file the product produces.
    const artifactId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd7";
    const key = `projects/${PROJECT_ID}/${artifactId}`;
    const { pool } = createArchivePool({
      selectedFiles: [
        fileRow({
          id: artifactId,
          name: "Landing Page Artifact",
          kind: "generated_artifact",
          storage_path: key,
          size_bytes: null,
        }),
      ],
    });
    const routes = createFilesArchiveRoutes(
      pool,
      storageOf({ [key]: "<html>generated</html>" }, new Set(), new Set([key])),
    );

    const res = await routes.archive(archiveRequest({ file_ids: [artifactId] }), CTX);

    expect(res.status).toBe(200);
    expect(res.headers.get("X-Archive-File-Count")).toBe("1");
    expect(res.headers.get("X-Archive-Skipped-Count")).toBe("0");
    const zip = await JSZip.loadAsync(await res.arrayBuffer());
    expect(fileEntryNames(zip)).toEqual(["Landing Page Artifact"]);
    expect(await zip.file("Landing Page Artifact")?.async("string")).toBe("<html>generated</html>");
  });

  test("a row nothing can size stays skipped rather than being admitted as zero", async () => {
    // The probe is a second opinion, not a bypass: when neither the catalog nor
    // the object can size a row it must not enter the archive at size 0, or an
    // unbounded object walks past the byte cap for free.
    const unsizedId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd8";
    const key = `projects/${PROJECT_ID}/${unsizedId}`;
    const { pool } = createArchivePool({
      selectedFiles: [fileRow({ id: unsizedId, name: "mystery.bin", storage_path: key, size_bytes: null })],
    });
    // `sized` stays empty, so `head` answers null for this key.
    const routes = createFilesArchiveRoutes(pool, storageOf({ [key]: "bytes" }));

    const err = await routes.archive(archiveRequest({ file_ids: [unsizedId] }), CTX).catch((e: unknown) => e);

    expect(err).toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });
  });

  test("two rows resolving to the same path become name.ext and name (2).ext", async () => {
    const firstId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
    const secondId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2";
    const firstKey = `projects/${PROJECT_ID}/${firstId}`;
    const secondKey = `projects/${PROJECT_ID}/${secondId}`;
    const { pool } = createArchivePool({
      selectedFiles: [
        fileRow({ id: secondId, name: "logo.png", mime_type: "image/png", storage_path: secondKey }),
        fileRow({ id: firstId, name: "logo.png", mime_type: "image/png", storage_path: firstKey }),
      ],
    });
    const routes = createFilesArchiveRoutes(pool, storageOf({ [firstKey]: "FIRST", [secondKey]: "SECOND" }));

    const res = await routes.archive(archiveRequest({ file_ids: [firstId, secondId] }), CTX);

    const zip = await JSZip.loadAsync(await res.arrayBuffer());
    expect(fileEntryNames(zip)).toEqual(["logo (2).png", "logo.png"]);
    // Lower id keeps the bare name, so two identical requests agree.
    expect(await zip.file("logo.png")?.async("string")).toBe("FIRST");
    expect(await zip.file("logo (2).png")?.async("string")).toBe("SECOND");
  });

  test("a legacy `../` name cannot write outside the archive root", async () => {
    const fileId = "ffffffff-ffff-4fff-8fff-fffffffffff1";
    const key = `projects/${PROJECT_ID}/${fileId}`;
    const { pool } = createArchivePool({
      selectedFiles: [fileRow({ id: fileId, name: "../../etc/passwd", storage_path: key })],
    });
    const routes = createFilesArchiveRoutes(pool, storageOf({ [key]: "x" }));

    const res = await routes.archive(archiveRequest({ file_ids: [fileId] }), CTX);

    const zip = await JSZip.loadAsync(await res.arrayBuffer());
    const names = fileEntryNames(zip);
    expect(names).toContain("__/__/etc/passwd");
    for (const name of names) {
      expect(name.split("/")).not.toContain("..");
      expect(name.startsWith("/")).toBe(false);
    }
  });

  test("a selection over the byte cap is refused with both numbers in MB", async () => {
    const fileId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee1";
    const { pool } = createArchivePool({
      selectedFiles: [fileRow({ id: fileId, size_bytes: String(412 * 1024 * 1024) })],
    });
    const routes = createFilesArchiveRoutes(pool, storageOf({}));

    const err = await routes.archive(archiveRequest({ file_ids: [fileId] }), CTX).catch((e: unknown) => e);

    expect(err).toMatchObject({ statusCode: 413, code: "ARCHIVE_TOO_LARGE" });
    expect((err as Error).message).toContain("412");
    expect((err as Error).message).toContain("250");
  });

  test("folder expansion reads at most one row past the file cap, then refuses", async () => {
    const folderId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9";
    const { pool, calls } = createArchivePool({
      existingFolderIds: [folderId],
      expandedFiles: Array.from({ length: ARCHIVE_MAX_FILES + 1 }, (_, i) =>
        fileRow({ id: `cccccccc-cccc-4ccc-8ccc-${String(i).padStart(12, "0")}`, parent_folder_id: folderId }),
      ),
    });
    const routes = createFilesArchiveRoutes(pool, storageOf({}));

    const err = await routes.archive(archiveRequest({ folder_ids: [folderId] }), CTX).catch((e: unknown) => e);

    expect(err).toMatchObject({ statusCode: 413, code: "ARCHIVE_TOO_LARGE" });
    expect((err as Error).message).toContain(`more than ${ARCHIVE_MAX_FILES} files`);
    const expansion = calls.find(
      (call) => !call.sql.includes("AS folder_path") && call.sql.includes("fp.ancestry && $2::uuid[]"),
    );
    expect(expansion?.sql).toContain("LIMIT $3");
    expect(expansion?.params[2]).toBe(ARCHIVE_MAX_FILES + 1);
  });

  test("an empty folder on its own downloads as that folder, with no files", async () => {
    const folderId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbba";
    const { pool } = createArchivePool({ existingFolderIds: [folderId], selectedFolderTree: ["Drafts/Old"] });
    const routes = createFilesArchiveRoutes(pool, storageOf({}));

    const res = await routes.archive(archiveRequest({ folder_ids: [folderId] }), CTX);

    expect(res.status).toBe(200);
    expect(res.headers.get("X-Archive-File-Count")).toBe("0");
    const zip = await JSZip.loadAsync(await res.arrayBuffer());
    expect(fileEntryNames(zip)).toEqual([]);
    expect(zip.files["Drafts/Old/"]?.dir).toBe(true);
  });

  test("more empty folders than the cap are refused with a sentence about folders", async () => {
    const folderId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const { pool, calls } = createArchivePool({
      existingFolderIds: [folderId],
      selectedFolderTree: Array.from({ length: ARCHIVE_MAX_FILES + 1 }, (_, i) => `Big/empty-${i}`),
    });
    const routes = createFilesArchiveRoutes(pool, storageOf({}));

    const err = await routes.archive(archiveRequest({ folder_ids: [folderId] }), CTX).catch((e: unknown) => e);

    expect(err).toMatchObject({ statusCode: 413, code: "ARCHIVE_TOO_LARGE" });
    expect((err as Error).message).toContain(`more than ${ARCHIVE_MAX_FILES} empty folders`);
    const folderQuery = calls.find((call) => call.sql.includes("AS folder_path"));
    expect(folderQuery?.params[2]).toBe(ARCHIVE_MAX_FILES + 1);
  });

  test("an all-skipped selection fails with a human sentence rather than an empty zip", async () => {
    const linkId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee2";
    const { pool } = createArchivePool({
      selectedFiles: [fileRow({ id: linkId, kind: "link", storage_path: null })],
    });
    const routes = createFilesArchiveRoutes(pool, storageOf({}));

    const err = await routes.archive(archiveRequest({ file_ids: [linkId] }), CTX).catch((e: unknown) => e);

    expect(err).toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });
    expect((err as Error).message).toMatch(/\s/);
    expect((err as Error).message.toLowerCase()).toContain("download");
  });

  test("rejects a malformed body, a non-UUID id, and an oversized selection", async () => {
    const { pool } = createArchivePool({});
    const routes = createFilesArchiveRoutes(pool, storageOf({}));

    const empty = await routes.archive(archiveRequest({}), CTX).catch((e: unknown) => e);
    expect(empty).toMatchObject({ statusCode: 400 });

    const notUuid = await routes.archive(archiveRequest({ file_ids: ["nope"] }), CTX).catch((e: unknown) => e);
    expect(notUuid).toMatchObject({ statusCode: 400 });

    const notArray = await routes.archive(archiveRequest({ file_ids: "abc" }), CTX).catch((e: unknown) => e);
    expect(notArray).toMatchObject({ statusCode: 400 });

    const tooMany = Array.from(
      { length: ARCHIVE_MAX_SELECTION_IDS + 1 },
      (_, i) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, "0")}`,
    );
    const overflow = await routes.archive(archiveRequest({ file_ids: tooMany }), CTX).catch((e: unknown) => e);
    expect(overflow).toMatchObject({ statusCode: 400 });
  });

  test("a folder id outside this project 404s before any expansion runs", async () => {
    const folderId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee3";
    const { pool, calls } = createArchivePool({ existingFolderIds: [] });
    const routes = createFilesArchiveRoutes(pool, storageOf({}));

    const err = await routes.archive(archiveRequest({ folder_ids: [folderId] }), CTX).catch((e: unknown) => e);

    expect(err).toMatchObject({ statusCode: 404, code: "NOT_FOUND" });
    expect(expansionQueryCount(calls)).toBe(0);
  });
});
