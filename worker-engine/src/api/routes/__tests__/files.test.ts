/**
 * Files routes — unit tests for MIME allowlist + pure validation.
 *
 * Full HTTP + DB integration tests land in a DB-backed suite alongside
 * T1.A.7 server wiring (follows teams.test.ts pattern).
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageDriver } from "../../../storage/index.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import type { ProjectAccessContext } from "../../middleware/project-access.ts";
import { createFilesRoutes } from "../files.ts";
import { createFileContentHandlers } from "../files-content-handlers.ts";
import {
  chooseAvailableFileName,
  type FileRow,
  ILLUSTRATOR_NOT_PDF_COMPATIBLE,
  isAllowedMime,
  parseFileListLimit,
  prepareSvgUploadBytes,
  requireIllustratorPdf,
  resolveLegacyGeneratedArtifactPath,
  safeInlineContentType,
  uploadMimeForName,
  validateName,
  withFileUploadLock,
} from "../files-helpers.ts";

describe("file name validation", () => {
  test("strips separators and control characters, and never returns a name no project path can carry", () => {
    expect(validateName(" invalid\\path.txt ")).toBe("invalidpath.txt");
    expect(validateName("a/b.md")).toBe("ab.md");
    for (const name of [".", "..", "\\", "/"]) expect(() => validateName(name)).toThrow();
    expect(validateName("..notes.md")).toBe("..notes.md");
  });
});

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new Response(text).body as ReadableStream<Uint8Array>;
}

const FILE_ROUTE_KEYS = [
  "deleteFile",
  "download",
  "getFile",
  "listFiles",
  "listVersions",
  "restoreFile",
  "storageUsage",
  "stream",
  "textSave",
  "updateFile",
  "uploadChunk",
  "uploadChunkCancel",
  "uploadChunkComplete",
  "uploadChunkStatus",
  "uploadInit",
  "versionContent",
] as const;

describe("createFilesRoutes", () => {
  test("keeps the public route handler surface stable", () => {
    const routes = createFilesRoutes({} as never) as Record<string, unknown>;

    expect(Object.keys(routes).sort()).toEqual([...FILE_ROUTE_KEYS].sort());
    for (const key of FILE_ROUTE_KEYS) {
      expect(routes[key]).toBeFunction();
    }
  });

  test("global admins can read file metadata across team boundaries", async () => {
    const fileId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        if (sql.includes("SELECT pf.project_id") && sql.includes("FROM project_files pf")) {
          return { rows: params.length === 1 ? [{ project_id: projectId }] : [] };
        }
        if (sql.includes("SELECT id, team_id, status, visibility")) {
          return {
            rows: [
              {
                id: projectId,
                team_id: "foreign-team",
                status: "active",
                visibility: "private",
                default_access: "view",
                created_by: "project-owner",
              },
            ],
          };
        }
        if (sql.includes("FROM project_collaborators") && !sql.includes("SELECT pf.id, pf.project_id"))
          return { rows: [] };
        if (sql.includes("SELECT pf.id, pf.project_id")) {
          return {
            rows: [
              {
                id: fileId,
                project_id: projectId,
                kind: "generated_artifact",
                name: "design.md",
                mime_type: "text/markdown",
                size_bytes: 10,
                upload_status: "active",
                deleted_at: null,
              },
            ],
          };
        }
        return { rows: [] };
      },
    };
    const routes = createFilesRoutes(pool as never);
    const ctx: AuthContext = {
      userId: "studio-admin",
      email: "admin@awesomic.test",
      name: "Studio Admin",
      userRole: "admin",
      sessionToken: "token",
      teamId: "admin-team",
      teamName: "Admin Team",
      teamRole: "owner",
    };

    const response = await routes.getFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ file: { id: fileId, project_id: projectId } });
  });

  test("soft-deleted files still resolve their project so restore can run", async () => {
    const fileId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    let resolverSql = "";
    let restoreSql = "";
    const query = async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("SELECT workspace_model_enabled FROM projects")) {
        return { rows: [{ workspace_model_enabled: false }] };
      }
      if (sql.includes("project_workspace_rollout_state")) return { rows: [] };
      if (sql.includes("FROM project_files pf") && sql.includes("FOR UPDATE OF pf")) {
        return {
          rows: [
            {
              id: fileId,
              project_id: projectId,
              parent_folder_id: null,
              name: "design.md",
              deleted_at: "2026-07-28T12:00:00.000Z",
              metadata: {},
              current_storage_path: null,
              current_size_bytes: null,
              current_checksum_sha256: null,
              mime_type: "text/markdown",
            },
          ],
        };
      }
      if (sql.includes("SELECT pf.project_id") && sql.includes("FROM project_files pf")) {
        resolverSql = sql;
        return { rows: [{ project_id: projectId }] };
      }
      if (sql.includes("SELECT id, team_id, status, visibility")) {
        return {
          rows: [
            {
              id: projectId,
              team_id: "team-1",
              status: "active",
              visibility: "private",
              default_access: "view",
              created_by: "user-1",
            },
          ],
        };
      }
      if (sql.includes("FROM project_collaborators") && !sql.includes("SELECT pf.id, pf.project_id"))
        return { rows: [] };
      if (sql.includes("UPDATE project_files") && sql.includes("SET deleted_at = NULL")) {
        restoreSql = sql;
        return { rows: [{ id: fileId }] };
      }
      if (sql.includes("SELECT pf.id, pf.project_id")) {
        return { rows: [{ id: fileId, project_id: projectId, name: "design.md", deleted_at: null }] };
      }
      return { rows: [] };
    };
    const pool = {
      query,
      connect: async () => ({
        query,
        release() {},
      }),
    };
    const routes = createFilesRoutes(pool as never);
    const ctx: AuthContext = {
      userId: "user-1",
      email: "user@awesomic.test",
      name: "User",
      userRole: "user",
      sessionToken: "token",
      teamId: "team-1",
      teamName: "Team",
      teamRole: "owner",
    };

    const response = await routes.restoreFile(
      new Request(`http://x/files/${fileId}/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expected_deleted_at: "2026-07-28T12:00:00.000Z" }),
      }),
      ctx,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ file: { id: fileId, project_id: projectId } });
    expect(resolverSql).not.toContain("pf.deleted_at");
    expect(restoreSql).toContain("metadata = metadata -");
  });

  test("repeated DELETE on an already soft-deleted file returns the same recoverable receipt instead of 404", async () => {
    const fileId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    let deletedAt: string | null = null;
    const query = async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("SELECT pf.project_id") && sql.includes("FROM project_files pf")) {
        if (sql.includes("pf.deleted_at IS NULL") && deletedAt !== null) return { rows: [] };
        return { rows: [{ project_id: projectId }] };
      }
      if (sql.includes("SELECT id, team_id, status, visibility")) {
        return {
          rows: [
            {
              id: projectId,
              team_id: "team-1",
              status: "active",
              visibility: "private",
              default_access: "view",
              created_by: "user-1",
            },
          ],
        };
      }
      if (sql.includes("FROM project_collaborators") && !sql.includes("SELECT pf.id, pf.project_id"))
        return { rows: [] };
      if (sql.includes("SELECT workspace_model_enabled FROM projects")) {
        return { rows: [{ workspace_model_enabled: false }] };
      }
      if (sql.includes("project_workspace_rollout_state")) return { rows: [] };
      if (sql.includes("FROM project_files pf") && sql.includes("FOR UPDATE OF pf")) {
        return {
          rows: [
            {
              id: fileId,
              project_id: projectId,
              parent_folder_id: null,
              name: "design.md",
              deleted_at: deletedAt,
              metadata: {},
              purpose: null,
              upload_status: "active",
              current_storage_path: null,
              current_size_bytes: null,
              current_checksum_sha256: null,
              mime_type: "text/markdown",
            },
          ],
        };
      }
      if (sql.includes("UPDATE project_files") && sql.includes("SET deleted_at = COALESCE(deleted_at, NOW())")) {
        deletedAt ??= "2026-07-28T12:00:00.000Z";
        return { rows: [{ id: fileId, deleted_at: deletedAt }] };
      }
      return { rows: [] };
    };
    const pool = {
      query,
      connect: async () => ({
        query,
        release() {},
      }),
    };
    const routes = createFilesRoutes(pool as never);
    const ctx: AuthContext = {
      userId: "user-1",
      email: "user@awesomic.test",
      name: "User",
      userRole: "user",
      sessionToken: "token",
      teamId: "team-1",
      teamName: "Team",
      teamRole: "owner",
    };

    const first = await routes.deleteFile(
      new Request(`http://x/files/${fileId}?recoverable_receipt=1`, { method: "DELETE" }),
      ctx,
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ deleted_at: "2026-07-28T12:00:00.000Z" });

    const second = await routes.deleteFile(
      new Request(`http://x/files/${fileId}?recoverable_receipt=1`, { method: "DELETE" }),
      ctx,
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ deleted_at: "2026-07-28T12:00:00.000Z" });
  });

  test("a repeated DELETE answers with the receipt and leaves a newer file at the old path untouched", async () => {
    // The row was deleted long ago and a newer file now lives at its path. A
    // stale DELETE (second tab, retry, retained selection) must not unlink it.
    const fileId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const deletedAt = "2026-07-28T12:00:00.000Z";
    const artifactsRoot = mkdtempSync(join(tmpdir(), "files-repeat-delete-"));
    const projectRoot = join(artifactsRoot, "projects", projectId);
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(join(projectRoot, "brief.pdf"), "NEW BYTES");
    const writes: string[] = [];
    const query = async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("SELECT pf.project_id") && sql.includes("FROM project_files pf")) {
        if (sql.includes("pf.deleted_at IS NULL")) return { rows: [] };
        return { rows: [{ project_id: projectId }] };
      }
      if (sql.includes("SELECT id, team_id, status, visibility")) {
        return {
          rows: [
            {
              id: projectId,
              team_id: "team-1",
              status: "active",
              visibility: "private",
              default_access: "view",
              created_by: "user-1",
            },
          ],
        };
      }
      if (sql.includes("SELECT workspace_model_enabled FROM projects")) {
        return { rows: [{ workspace_model_enabled: false }] };
      }
      if (sql.includes("FROM project_files pf") && sql.includes("FOR UPDATE OF pf")) {
        return {
          rows: [
            {
              id: fileId,
              project_id: projectId,
              parent_folder_id: null,
              name: "brief.pdf",
              deleted_at: deletedAt,
              metadata: { source_path: "brief.pdf" },
              purpose: "chat_attachment",
              upload_status: "active",
              current_storage_path: null,
              current_size_bytes: null,
              current_checksum_sha256: null,
              mime_type: "application/pdf",
            },
          ],
        };
      }
      if (/^\s*(UPDATE|INSERT|DELETE)\b/i.test(sql)) writes.push(sql);
      if (sql.includes("UPDATE project_files") && sql.includes("SET deleted_at = COALESCE(deleted_at, NOW())")) {
        return { rows: [{ id: fileId, deleted_at: deletedAt }] };
      }
      return { rows: [] };
    };
    const pool = { query, connect: async () => ({ query, release() {} }) };
    const routes = createFilesRoutes(pool as never, { artifactsRoot });
    const ctx: AuthContext = {
      userId: "user-1",
      email: "user@awesomic.test",
      name: "User",
      userRole: "user",
      sessionToken: "token",
      teamId: "team-1",
      teamName: "Team",
      teamRole: "owner",
    };

    const res = await routes.deleteFile(
      new Request(`http://x/files/${fileId}?recoverable_receipt=1`, { method: "DELETE" }),
      ctx,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted_at: deletedAt });
    expect(readFileSync(join(projectRoot, "brief.pdf"), "utf8")).toBe("NEW BYTES");
    // Only the deletion's authority is (re)stamped; nothing else is written.
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("SET deleted_at = COALESCE(deleted_at, NOW())");
  });
});

describe("createFileContentHandlers", () => {
  test("cross-team text saves use the project's owning team storage prefix", async () => {
    const fileId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const file = {
      id: fileId,
      project_id: projectId,
      name: "design.md",
      mime_type: "text/markdown",
      current_version_id: "version-1",
      storage_path: "teams/project-team/projects/project/files/file/v1.md",
      deleted_at: null,
    } as FileRow;
    const putKeys: string[] = [];
    const storage: StorageDriver = {
      kind: "local",
      put: async (key) => {
        putKeys.push(key);
        return { etag: "checksum" };
      },
      copy: async () => {},
      head: async () => null,
      getStream: async () => new Response("").body as ReadableStream,
      delete: async () => {},
    };
    const client = {
      query: async (sql: string) => {
        if (sql.includes("current_version_id FROM project_files WHERE id = $1 FOR UPDATE"))
          return { rows: [{ current_version_id: "version-1" }] };
        if (sql.includes("SELECT COALESCE(MAX(version_number)")) return { rows: [{ next_version: 2 }] };
        return { rows: [] };
      },
      release: () => {},
    };
    const pool = {
      query: async () => ({ rows: [] }),
      connect: async () => client,
    };
    const handlers = createFileContentHandlers({
      pool: pool as never,
      fileIdFromUrl: () => fileId,
      versionNumberFromUrl: () => 1,
      loadFile: async () => file,
      storage,
    });
    const ctx: ProjectAccessContext = {
      userId: "studio-admin",
      email: "admin@awesomic.test",
      name: "Admin",
      userRole: "admin",
      sessionToken: "token",
      teamId: "admin-team",
      teamName: "Admin Team",
      teamRole: "owner",
      projectId,
      projectTeamId: "project-team",
      projectRole: "owner",
      projectVisibility: "private",
      projectDefaultAccess: "view",
      marketplaceTalentOnly: false,
    };

    const response = await handlers.textSave(
      new Request(`http://x/files/${fileId}/text-save`, {
        method: "POST",
        headers: { "If-Match": "version-1", "Content-Type": "application/json" },
        body: JSON.stringify({ content: "updated" }),
      }),
      ctx,
    );

    expect(response.status).toBe(200);
    expect(putKeys).toHaveLength(1);
    expect(putKeys[0]).toStartWith(`teams/project-team/projects/${projectId}/`);

    // Under 5M characters but over 5 MB of bytes: a clear 400, nothing stored.
    const save = handlers.textSave(
      new Request(`http://x/files/${fileId}/text-save`, {
        method: "POST",
        headers: { "If-Match": "version-1", "Content-Type": "application/json" },
        body: JSON.stringify({ content: "€".repeat(2 * 1024 * 1024) }),
      }),
      ctx,
    );
    await expect(save).rejects.toThrow("content must be ≤5 MB");
    expect(putKeys).toHaveLength(1);
  });
});

describe("file version handlers", () => {
  const FILE_ID = "11111111-1111-4111-8111-111111111111";
  const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
  const OTHER_PROJECT_ID = "33333333-3333-4333-8333-333333333333";

  function ctx(projectId: string): ProjectAccessContext {
    return {
      userId: "user-1",
      email: "owner@example.com",
      name: "Owner",
      userRole: "user",
      sessionToken: "token",
      teamId: "team-1",
      teamName: "Team",
      teamRole: "owner",
      projectId,
      projectTeamId: "team-1",
      projectRole: "owner",
      projectVisibility: "team",
      projectDefaultAccess: "edit",
    } as ProjectAccessContext;
  }

  function fileRow(overrides: Partial<FileRow> = {}): FileRow {
    return {
      id: FILE_ID,
      project_id: PROJECT_ID,
      kind: "generated_artifact",
      name: "index.html",
      storage_path: "teams/t/projects/p/files/f/v3.html",
      deleted_at: null,
      ...overrides,
    } as FileRow;
  }

  test("listVersions returns versions newest-first with numeric sizes", async () => {
    const pool = {
      query: async () => ({
        rows: [
          {
            version_number: 2,
            created_at: "2026-06-09T00:00:00Z",
            size_bytes: "29478",
            checksum_sha256: "a",
            change_note: "agent_write",
          },
          {
            version_number: 1,
            created_at: "2026-05-27T00:00:00Z",
            size_bytes: "66117",
            checksum_sha256: "b",
            change_note: "agent_write",
          },
        ],
      }),
    };
    const handlers = createFileContentHandlers({
      pool: pool as never,
      fileIdFromUrl: () => FILE_ID,
      versionNumberFromUrl: () => 1,
      loadFile: async () => fileRow(),
    });
    const res = await handlers.listVersions(new Request(`http://x/files/${FILE_ID}/versions`), ctx(PROJECT_ID));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { versions: Array<{ version_number: number; size_bytes: number }> };
    expect(body.versions.map((v) => v.version_number)).toEqual([2, 1]);
    expect(body.versions[0]?.size_bytes).toBe(29478);
  });

  test("listVersions 404s when the file belongs to another project", async () => {
    const handlers = createFileContentHandlers({
      pool: { query: async () => ({ rows: [] }) } as never,
      fileIdFromUrl: () => FILE_ID,
      versionNumberFromUrl: () => 1,
      loadFile: async () => fileRow({ project_id: OTHER_PROJECT_ID }),
    });
    await expect(
      handlers.listVersions(new Request(`http://x/files/${FILE_ID}/versions`), ctx(PROJECT_ID)),
    ).rejects.toThrow();
  });

  test("versionContent streams the version's own blob with an inline-safe content type", async () => {
    const getStreamPaths: string[] = [];
    const storage: StorageDriver = {
      kind: "local",
      put: async () => ({ etag: "e" }),
      copy: async () => {},
      head: async () => null,
      getStream: async (path) => {
        getStreamPaths.push(path);
        return new Response("<html>v1</html>").body as ReadableStream;
      },
      delete: async () => {},
    };
    const handlers = createFileContentHandlers({
      pool: { query: async () => ({ rows: [{ storage_path: "teams/t/projects/p/files/f/v1.html" }] }) } as never,
      fileIdFromUrl: () => FILE_ID,
      versionNumberFromUrl: () => 1,
      loadFile: async () => fileRow({ mime_type: "text/html" }),
      storage,
    });
    const res = await handlers.versionContent(
      new Request(`http://x/files/${FILE_ID}/versions/1/content`),
      ctx(PROJECT_ID),
    );
    expect(res.status).toBe(200);
    // HTML is neutralised to octet-stream so opening the URL directly can't
    // execute script in the app origin (the preview reads bytes into a sandboxed
    // srcDoc, so rendering is unaffected).
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(getStreamPaths).toEqual(["teams/t/projects/p/files/f/v1.html"]);
    expect(await res.text()).toBe("<html>v1</html>");
  });

  test("versionContent 404s for a nonexistent version number", async () => {
    const handlers = createFileContentHandlers({
      pool: { query: async () => ({ rows: [] }) } as never,
      fileIdFromUrl: () => FILE_ID,
      versionNumberFromUrl: () => 99,
      loadFile: async () => fileRow(),
    });
    await expect(
      handlers.versionContent(new Request(`http://x/files/${FILE_ID}/versions/99/content`), ctx(PROJECT_ID)),
    ).rejects.toThrow();
  });

  test("versionContent 404s when the file belongs to another project", async () => {
    const handlers = createFileContentHandlers({
      pool: { query: async () => ({ rows: [{ storage_path: "teams/t/projects/p/files/f/v1.html" }] }) } as never,
      fileIdFromUrl: () => FILE_ID,
      versionNumberFromUrl: () => 1,
      loadFile: async () => fileRow({ project_id: OTHER_PROJECT_ID }),
    });
    await expect(
      handlers.versionContent(new Request(`http://x/files/${FILE_ID}/versions/1/content`), ctx(PROJECT_ID)),
    ).rejects.toThrow();
  });
});

describe("isAllowedMime", () => {
  test("accepts image/* families", () => {
    expect(isAllowedMime("image/png")).toBe(true);
    expect(isAllowedMime("image/webp")).toBe(true);
  });

  test("accepts SVG uploads (sanitised at ingest; still never served inline)", () => {
    // SVG is an allowed *upload* type — it is reject-validated at ingest and
    // only ever served as a download (see safeInlineContentType below).
    expect(isAllowedMime("image/svg+xml")).toBe(true);
    expect(isAllowedMime("IMAGE/SVG+XML; charset=utf-8")).toBe(true);
  });

  test("accepts video/* families", () => {
    expect(isAllowedMime("video/mp4")).toBe(true);
    expect(isAllowedMime("video/quicktime")).toBe(true);
  });

  test("accepts audio/* families but rejects unrelated binary types", () => {
    expect(isAllowedMime("audio/mpeg")).toBe(true);
    expect(isAllowedMime("application/x-executable")).toBe(false);
  });

  test("accepts safe text types (explicit allowlist only)", () => {
    expect(isAllowedMime("text/plain")).toBe(true);
    expect(isAllowedMime("text/markdown")).toBe(true);
    expect(isAllowedMime("text/csv")).toBe(true);
    expect(isAllowedMime("text/x-markdown")).toBe(true);
  });

  test("rejects XSS-capable text types (§3.2.5)", () => {
    expect(isAllowedMime("text/html")).toBe(false);
    expect(isAllowedMime("text/html; charset=utf-8")).toBe(false);
    expect(isAllowedMime("text/javascript")).toBe(false);
    expect(isAllowedMime("text/css")).toBe(false);
    expect(isAllowedMime("text/xml")).toBe(false);
    expect(isAllowedMime("text/x-sh")).toBe(false);
  });

  test("accepts font/* families", () => {
    expect(isAllowedMime("font/woff2")).toBe(true);
    expect(isAllowedMime("font/ttf")).toBe(true);
  });

  test("accepts explicit application/* allowlist", () => {
    expect(isAllowedMime("application/pdf")).toBe(true);
    expect(isAllowedMime("application/zip")).toBe(true);
    expect(isAllowedMime("application/json")).toBe(true);
  });

  test("rejects dangerous application types (§3.2.5)", () => {
    expect(isAllowedMime("application/javascript")).toBe(false);
    expect(isAllowedMime("application/x-shellscript")).toBe(false);
    expect(isAllowedMime("application/x-executable")).toBe(false);
    // octet-stream was previously allowed; rejected now because it would
    // neutralise the allowlist (any bytes, any purpose). Callers must
    // declare a real MIME.
    expect(isAllowedMime("application/octet-stream")).toBe(false);
  });

  test("rejects unknown types", () => {
    expect(isAllowedMime("model/gltf+json")).toBe(false);
    expect(isAllowedMime("")).toBe(false);
  });
});

describe("Illustrator (.ai) uploads", () => {
  test("an .ai is stored as a PDF whatever MIME the browser declared", () => {
    for (const declared of ["application/postscript", "", "application/illustrator", "text/html"]) {
      expect(uploadMimeForName("flyer.ai", declared)).toBe("application/pdf");
      expect(uploadMimeForName("FLYER.AI", declared)).toBe("application/pdf");
    }
  });

  test("PostScript stays refused for every name that is not .ai", () => {
    expect(isAllowedMime(uploadMimeForName("poster.eps", "application/postscript"))).toBe(false);
    expect(isAllowedMime(uploadMimeForName("flyer.ai.eps", "application/postscript"))).toBe(false);
    expect(uploadMimeForName("chai", "text/plain")).toBe("text/plain");
  });

  const guarded = async (chunks: string[]) => {
    const encoder = new TextEncoder();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return new Response(await requireIllustratorPdf(source)).text();
  };

  test("the guard passes PDF bytes through untouched, even when %PDF spans chunks", async () => {
    expect(await guarded(["%PDF-1.7\n", "body"])).toBe("%PDF-1.7\nbody");
    expect(await guarded(["%", "P", "DF", "-1.4"])).toBe("%PDF-1.4");
  });

  test("the guard refuses PostScript, HTML, and anything too short to be a PDF", async () => {
    for (const chunks of [["%!PS-Adobe-3.0"], ["<html>"], ["%P", "S"], ["%PD"], [" %PDF-1.4"]]) {
      await expect(guarded(chunks)).rejects.toThrow(ILLUSTRATOR_NOT_PDF_COMPATIBLE);
    }
  });
});

describe("resolveLegacyGeneratedArtifactPath", () => {
  test("resolves legacy generated artifact storage paths under artifacts root", () => {
    expect(
      resolveLegacyGeneratedArtifactPath(
        { kind: "generated_artifact", storage_path: "run-1/ui_design/index.html" },
        "/repo/worker-engine/artifacts",
      ),
    ).toBe("/repo/worker-engine/artifacts/run-1/ui_design/index.html");
  });

  test("ignores project-storage keys that already live in file storage", () => {
    expect(
      resolveLegacyGeneratedArtifactPath(
        { kind: "generated_artifact", storage_path: "teams/t/projects/p/files/f/v1.html" },
        "/repo/worker-engine/artifacts",
      ),
    ).toBeNull();
  });

  test("rejects traversal and non-generated files", () => {
    expect(
      resolveLegacyGeneratedArtifactPath(
        { kind: "generated_artifact", storage_path: "../outside.html" },
        "/repo/worker-engine/artifacts",
      ),
    ).toBeNull();
    expect(
      resolveLegacyGeneratedArtifactPath(
        { kind: "file", storage_path: "run-1/ui_design/index.html" },
        "/repo/worker-engine/artifacts",
      ),
    ).toBeNull();
  });
});

describe("safeInlineContentType", () => {
  test("serves active document/script uploads as bytes instead of executable inline content", () => {
    expect(safeInlineContentType("image/svg+xml")).toBe("application/octet-stream");
    expect(safeInlineContentType("IMAGE/SVG+XML; charset=utf-8")).toBe("application/octet-stream");
    expect(safeInlineContentType("text/html")).toBe("application/octet-stream");
    expect(safeInlineContentType("application/xhtml+xml")).toBe("application/octet-stream");
    expect(safeInlineContentType("application/javascript")).toBe("application/octet-stream");
  });

  test("keeps safe inline MIME types unchanged", () => {
    expect(safeInlineContentType("image/png")).toBe("image/png");
    expect(safeInlineContentType("text/plain")).toBe("text/plain");
  });
});

describe("prepareSvgUploadBytes", () => {
  const BENIGN_SVG = `<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>`;

  test("returns null for non-SVG MIME (caller streams the original body)", async () => {
    expect(await prepareSvgUploadBytes("image/png", streamOf("\x89PNG..."))).toBeNull();
    expect(await prepareSvgUploadBytes(null, streamOf("data"))).toBeNull();
  });

  test("returns the safe bytes for a benign SVG", async () => {
    const bytes = await prepareSvgUploadBytes("image/svg+xml", streamOf(BENIGN_SVG));
    expect(bytes).not.toBeNull();
    expect(new TextDecoder().decode(bytes as Uint8Array)).toBe(BENIGN_SVG);
  });

  test("rejects a malicious SVG declared as image/svg+xml", async () => {
    const evil = `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(document.cookie)</script></svg>`;
    await expect(prepareSvgUploadBytes("image/svg+xml", streamOf(evil))).rejects.toThrow(/invalid_svg/);
  });

  test("rejects non-SVG content smuggled under the SVG MIME", async () => {
    await expect(
      prepareSvgUploadBytes("image/svg+xml", streamOf("<html><body>not an svg</body></html>")),
    ).rejects.toThrow(/invalid_svg/);
  });
});

describe("parseFileListLimit", () => {
  test("defaults to the classic page size when no limit is asked for", () => {
    expect(parseFileListLimit(null)).toBe(200);
  });

  test.each([
    ["1", 1],
    ["1000", 1000],
  ])("accepts %s", (raw, expected) => {
    expect(parseFileListLimit(raw)).toBe(expected);
  });

  test.each(["", "0", "01", "1001", "9999", "-5", "2.5", "1e3", "abc"])("refuses %p", (raw) => {
    expect(parseFileListLimit(raw)).toBeNull();
  });
});

describe("chooseAvailableFileName", () => {
  test("keeps a new name unchanged", () => {
    expect(chooseAvailableFileName("index.html", new Set(["style.css"]))).toBe("index.html");
  });

  test("adds a numeric suffix before the extension on case-insensitive collisions", () => {
    expect(chooseAvailableFileName("index.html", new Set(["INDEX.html", "index (1).html"]))).toBe("index (2).html");
  });

  test("adds a numeric suffix to names without extensions and dotfiles", () => {
    expect(chooseAvailableFileName("README", new Set(["readme"]))).toBe("README (1)");
    expect(chooseAvailableFileName(".env", new Set([".env"]))).toBe(".env (1)");
  });

  test("keeps suffixed collision names within the 240-character route limit", () => {
    const requested = `${"a".repeat(235)}.html`;
    const candidate = chooseAvailableFileName(requested, new Set([requested]));

    expect(candidate).toEndWith(" (1).html");
    expect(candidate.length).toBe(240);
  });
});

describe("withFileUploadLock", () => {
  test("serializes overlapping work for the same file id", async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    let resolveFirst!: () => void;

    const firstMayFinish = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    const first = withFileUploadLock("file-1", async () => {
      events.push("first:start");
      resolveFirst();
      await firstMayFinish;
      events.push("first:end");
      return "first";
    });

    await firstStarted;
    const second = withFileUploadLock("file-1", async () => {
      events.push("second:start");
      return "second";
    });

    await Promise.resolve();
    expect(events).toEqual(["first:start"]);

    releaseFirst();
    expect(await first).toBe("first");
    expect(await second).toBe("second");
    expect(events).toEqual(["first:start", "first:end", "second:start"]);
  });
});
