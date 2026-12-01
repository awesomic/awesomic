import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolveProjectWorkspacePath } from "@/agent/workspace.ts";
import { CanonicalProjectFileVersionConflictError } from "@/agent/workspace-sync.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getTestPool, isDbReachable, type PgPool } from "../../../__tests__/setup.ts";
import {
  createProjectVideoWriteRoutes,
  VIDEO_ASSET_MAX_BYTES,
  VIDEO_COMPOSITION_MAX_BYTES,
  VIDEO_EXPORT_MAX_BYTES,
} from "../project-video-writes.ts";

const DB_AVAILABLE = await isDbReachable();

function mount(
  handler: (request: Request, context: AuthContext) => Promise<Response>,
  context: AuthContext,
): (request: Request) => Promise<Response> {
  return withErrorHandler((request) => handler(request, context));
}

function compositionRequest(projectId: string, content: string, expectedVersionId: string | null = null): Request {
  return new Request(`http://localhost/projects/${projectId}/video/composition`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      content,
      expected_version_id: expectedVersionId,
    }),
  });
}

function assetRequest(
  projectId: string,
  body: Blob = new Blob(["asset"], { type: "video/mp4" }),
  filename = "clip.mp4",
  headers?: HeadersInit,
): Request {
  return new Request(`http://localhost/projects/${projectId}/video/asset?filename=${encodeURIComponent(filename)}`, {
    method: "POST",
    headers: { "Content-Type": body.type, ...headers },
    body,
  });
}

const unitProjectId = "11111111-1111-4111-8111-111111111111";
const unitTeamId = "22222222-2222-4222-8222-222222222222";
const unitOtherTeamId = "33333333-3333-4333-8333-333333333333";
const unitAuth: AuthContext = {
  userId: "44444444-4444-4444-8444-444444444444",
  email: "writer@test.local",
  name: "Writer",
  userRole: "user",
  sessionToken: "token",
  teamId: unitTeamId,
  teamName: "writers",
  teamRole: "member",
};

function unitPool(options: { createdBy?: string; collaboratorRole?: "editor" | "viewer" | null } = {}): PgPool {
  const { createdBy = unitAuth.userId, collaboratorRole = null } = options;
  return {
    query: async (sql: string) => {
      if (sql.includes("FROM projects")) {
        return {
          rows: [
            {
              id: unitProjectId,
              team_id: unitTeamId,
              status: "active",
              visibility: "private",
              default_access: "none",
              created_by: createdBy,
              workspace_model_enabled: true,
            },
          ],
        };
      }
      if (sql.includes("FROM project_collaborators") && !sql.includes("AS has_project_team_membership")) {
        return { rows: collaboratorRole ? [{ role: collaboratorRole }] : [] };
      }
      // A caller outside the project's current team still belongs to it (a cross-team collaborator).
      if (sql.includes("AS has_project_team_membership")) {
        return { rows: [{ has_project_team_membership: true, has_task_as_creator: false }] };
      }
      if (sql.includes("SELECT EXISTS")) return { rows: [{ exists: false }] };
      throw new Error(`unexpected unit query: ${sql}`);
    },
  } as unknown as PgPool;
}

describe("project video write route contract", () => {
  test("workspace-enabled project composition, export, and asset upload use the canonical writer", async () => {
    const writeFile = mock(async (_pool, input) => ({
      fileId: input.path.endsWith("composition.json")
        ? "composition-file"
        : input.path.endsWith("final.mp4")
          ? "export-file"
          : "asset-file",
      versionId: "version-1",
      path: input.path,
      storagePath: `stored/${input.path}`,
      created: true,
    }));
    const routes = createProjectVideoWriteRoutes({ pool: unitPool(), writeFile });
    const saved = await mount(
      routes.putComposition,
      unitAuth,
    )(compositionRequest(unitProjectId, '{"schema_version":1}'));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ file_id: "composition-file", version_id: "version-1" });

    const exported = await mount(
      routes.postExport,
      unitAuth,
    )(
      new Request(`http://localhost/projects/${unitProjectId}/video/export`, {
        method: "POST",
        headers: {
          "Content-Type": "video/mp4",
          "X-Video-Source-Receipt": JSON.stringify({
            composition_version_id: unitProjectId,
            assets: [],
            expected_version_id: null,
          }),
        },
        body: new Blob(["mp4"]),
      }),
    );
    expect(exported.status).toBe(200);
    expect(await exported.json()).toEqual({
      file_id: "export-file",
      path: "video/renders/final.mp4",
      version_id: expect.any(String),
    });

    const uploaded = await mount(routes.postAsset, unitAuth)(assetRequest(unitProjectId));
    expect(uploaded.status).toBe(200);
    const uploadedBody = (await uploaded.json()) as {
      file_id: string;
      version_id: string;
      path: string;
      storage_path: string;
    };
    expect(uploadedBody).toEqual({
      file_id: "asset-file",
      version_id: "version-1",
      path: expect.stringMatching(/^video\/assets\/uploads\/[0-9a-f]{8}-clip\.mp4$/),
      storage_path: expect.stringMatching(/^stored\/video\/assets\/uploads\/[0-9a-f]{8}-clip\.mp4$/),
    });
    expect(writeFile.mock.calls.map((call) => call[1].path)).toEqual([
      "video/composition.json",
      "video/renders/final.mp4",
      uploadedBody.path,
    ]);
    expect(writeFile.mock.calls[2]?.[1]).toMatchObject({
      mimeType: "video/mp4",
      bytes: new Uint8Array([97, 115, 115, 101, 116]),
    });
  });

  test("missing composition expectation and missing export receipt never reach the writer", async () => {
    const writeFile = mock(async () => ({
      fileId: "unused",
      versionId: "unused",
      path: "unused",
      storagePath: "unused",
      created: true,
    }));
    const routes = createProjectVideoWriteRoutes({ pool: unitPool(), writeFile });
    const composition = await mount(
      routes.putComposition,
      unitAuth,
    )(
      new Request(`http://localhost/projects/${unitProjectId}/video/composition`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "{}" }),
      }),
    );
    expect(composition.status).toBe(400);
    const exported = await mount(
      routes.postExport,
      unitAuth,
    )(
      new Request(`http://localhost/projects/${unitProjectId}/video/export`, {
        method: "POST",
        headers: { "Content-Type": "video/mp4" },
        body: new Blob(["mp4"]),
      }),
    );
    expect(exported.status).toBe(400);
    const image = await mount(
      routes.postAsset,
      unitAuth,
    )(
      assetRequest(unitProjectId, new Blob(["image"], { type: "image/png" }), "image.png", {
        "Content-Length": String(20 * 1024 * 1024 + 1),
      }),
    );
    expect(image.status).toBe(413);
    expect(writeFile).not.toHaveBeenCalled();
  });
  test("asset uploads sanitize path components and use collision-resistant names", async () => {
    const writeFile = mock(async (_pool, input) => ({
      fileId: "asset-file",
      versionId: "version-1",
      path: input.path,
      storagePath: `stored/${input.path}`,
      created: true,
    }));
    const routes = createProjectVideoWriteRoutes({ pool: unitPool(), writeFile });
    const first = await mount(routes.postAsset, unitAuth)(assetRequest(unitProjectId, undefined, "../clip.mp4"));
    const second = await mount(routes.postAsset, unitAuth)(assetRequest(unitProjectId, undefined, "folder/clip.mp4"));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const paths = writeFile.mock.calls.map((call) => call[1].path);
    expect(paths[0]).toMatch(/^video\/assets\/uploads\/[0-9a-f]{8}-clip\.mp4$/);
    expect(paths[1]).toMatch(/^video\/assets\/uploads\/[0-9a-f]{8}-clip\.mp4$/);
    expect(paths[0]).not.toBe(paths[1]);
  });

  test("rejects invalid asset bodies, media types, filenames, and declared oversize", async () => {
    const writeFile = mock(async () => ({
      fileId: "unused",
      versionId: "unused",
      path: "unused",
      storagePath: "unused",
      created: true,
    }));
    const routes = createProjectVideoWriteRoutes({ pool: unitPool(), writeFile });

    const empty = await mount(
      routes.postAsset,
      unitAuth,
    )(assetRequest(unitProjectId, new Blob([], { type: "image/png" }), "empty.png"));
    expect(empty.status).toBe(400);
    const wrongType = await mount(
      routes.postAsset,
      unitAuth,
    )(assetRequest(unitProjectId, new Blob(["text"], { type: "text/plain" }), "notes.txt"));
    expect(wrongType.status).toBe(400);
    const invalidFilename = await mount(routes.postAsset, unitAuth)(assetRequest(unitProjectId, undefined, "../"));
    expect(invalidFilename.status).toBe(400);
    const oversized = await mount(
      routes.postAsset,
      unitAuth,
    )(assetRequest(unitProjectId, undefined, "large.mp4", { "Content-Length": String(VIDEO_ASSET_MAX_BYTES + 1) }));
    expect(oversized.status).toBe(413);
    expect(writeFile).not.toHaveBeenCalled();
  });

  test("keeps browser video export and asset writes at the 100 MiB edge bound", async () => {
    const writeFile = mock(async () => ({
      fileId: "unused",
      versionId: "unused",
      path: "unused",
      storagePath: "unused",
      created: true,
    }));
    const routes = createProjectVideoWriteRoutes({ pool: unitPool(), writeFile });
    const exportResponse = await mount(
      routes.postExport,
      unitAuth,
    )(
      new Request(`http://localhost/projects/${unitProjectId}/video/export`, {
        method: "POST",
        headers: {
          "Content-Type": "video/mp4",
          "Content-Length": String(VIDEO_EXPORT_MAX_BYTES + 1),
          "X-Video-Source-Receipt": JSON.stringify({
            composition_version_id: unitProjectId,
            assets: [],
            expected_version_id: null,
          }),
        },
        body: new Blob(["small body"]),
      }),
    );
    const assetResponse = await mount(
      routes.postAsset,
      unitAuth,
    )(
      assetRequest(unitProjectId, undefined, "large.mp4", {
        "Content-Length": String(VIDEO_ASSET_MAX_BYTES + 1),
      }),
    );

    expect(VIDEO_EXPORT_MAX_BYTES).toBe(100 * 1024 * 1024);
    expect(VIDEO_ASSET_MAX_BYTES).toBe(100 * 1024 * 1024);
    expect(exportResponse.status).toBe(413);
    expect(assetResponse.status).toBe(413);
    expect(writeFile).not.toHaveBeenCalled();
  });

  test("upload filenames must fit the final prefixed UTF-8 filesystem leaf before any write", async () => {
    const writeFile = mock(async (_pool, input) => ({
      fileId: "asset",
      versionId: "version",
      path: input.path,
      storagePath: "stored",
      created: true,
    }));
    const routes = createProjectVideoWriteRoutes({ pool: unitPool(), writeFile });
    for (const filename of ["x".repeat(256), "é".repeat(128), "x".repeat(247)]) {
      const response = await mount(routes.postAsset, unitAuth)(assetRequest(unitProjectId, undefined, filename));
      expect(response.status).toBe(400);
    }
    expect(writeFile).not.toHaveBeenCalled();
    for (const filename of ["x".repeat(246), "é".repeat(123)]) {
      const response = await mount(routes.postAsset, unitAuth)(assetRequest(unitProjectId, undefined, filename));
      expect(response.status).toBe(200);
      const body = (await response.json()) as { path: string };
      expect(Buffer.byteLength(body.path.split("/").at(-1) ?? "")).toBe(255);
    }
  });

  test("a cross-team editor collaborator writes composition, export, and assets under the project's team", async () => {
    const writeFile = mock(async (_pool, input) => ({
      fileId: "file",
      versionId: "version-1",
      path: input.path,
      storagePath: `stored/${input.path}`,
      created: true,
    }));
    const routes = createProjectVideoWriteRoutes({
      pool: unitPool({ createdBy: "client-owner", collaboratorRole: "editor" }),
      writeFile,
    });
    const collaborator = { ...unitAuth, teamId: unitOtherTeamId, teamRole: "owner" as const };

    const saved = await mount(routes.putComposition, collaborator)(compositionRequest(unitProjectId, "{}"));
    const exported = await mount(
      routes.postExport,
      collaborator,
    )(
      new Request(`http://localhost/projects/${unitProjectId}/video/export`, {
        method: "POST",
        headers: {
          "Content-Type": "video/mp4",
          "X-Video-Source-Receipt": JSON.stringify({
            composition_version_id: unitProjectId,
            assets: [],
            expected_version_id: null,
          }),
        },
        body: new Blob(["mp4"]),
      }),
    );
    const uploaded = await mount(routes.postAsset, collaborator)(assetRequest(unitProjectId));

    expect([saved.status, exported.status, uploaded.status]).toEqual([200, 200, 200]);
    expect(writeFile.mock.calls.map((call) => call[1].teamId)).toEqual([unitTeamId, unitTeamId, unitTeamId]);
  });

  test("passes expected_version_id into the atomic canonical write and preserves its conflict code", async () => {
    const writeFile = mock(async (_pool, input) => {
      expect(input.expectedVersionId).toBe("version-old");
      throw new CanonicalProjectFileVersionConflictError();
    });
    const routes = createProjectVideoWriteRoutes({ pool: unitPool(), writeFile: writeFile as never });
    const response = await mount(
      routes.putComposition,
      unitAuth,
    )(compositionRequest(unitProjectId, '{"schema_version":1}', "version-old"));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "VIDEO_COMPOSITION_VERSION_CONFLICT" });
    expect(writeFile).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ expectedVersionId: "version-old" }),
      undefined,
    );
  });

  test("a cross-team viewer collaborator cannot write and gets 404", async () => {
    const writeFile = mock(async () => ({
      fileId: "unused",
      versionId: "unused",
      path: "unused",
      storagePath: "unused",
      created: true,
    }));
    const routes = createProjectVideoWriteRoutes({
      pool: unitPool({ createdBy: "client-owner", collaboratorRole: "viewer" }),
      writeFile,
    });
    const response = await mount(routes.putComposition, {
      ...unitAuth,
      teamId: unitOtherTeamId,
    })(compositionRequest(unitProjectId, '{"schema_version":1}'));
    expect(response.status).toBe(404);
    expect(writeFile).not.toHaveBeenCalled();
  });

  test("rejects empty export bytes and oversized composition content", async () => {
    const routes = createProjectVideoWriteRoutes({
      pool: unitPool(),
      writeFile: mock(async () => ({
        fileId: "unused",
        versionId: "unused",
        path: "unused",
        storagePath: "unused",
        created: true,
      })),
    });
    const empty = await mount(
      routes.postExport,
      unitAuth,
    )(
      new Request(`http://localhost/projects/${unitProjectId}/video/export`, {
        method: "POST",
        headers: { "Content-Type": "video/mp4" },
        body: new Blob([]),
      }),
    );
    expect(empty.status).toBe(400);

    const oversized = await mount(
      routes.putComposition,
      unitAuth,
    )(compositionRequest(unitProjectId, JSON.stringify({ value: "x".repeat(VIDEO_COMPOSITION_MAX_BYTES) })));
    expect(oversized.status).toBe(413);
  });
});

describe.skipIf(!DB_AVAILABLE)("project video write routes", () => {
  let pool: PgPool;
  let teamId: string;
  let otherTeamId: string;
  let userId: string;
  let projectId: string;
  let flagOffProjectId: string;
  let auth: AuthContext;
  const objects = new Map<string, Uint8Array>();
  const storage: StorageDriver = {
    kind: "local",
    async put(key, stream) {
      objects.set(key, new Uint8Array(await new Response(stream).arrayBuffer()));
      return { etag: key };
    },
    async getStream(key) {
      const bytes = objects.get(key);
      if (!bytes) throw new Error(`missing test object ${key}`);
      const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      return new Response(body).body as ReadableStream;
    },
    async head(key) {
      const bytes = objects.get(key);
      return bytes ? { size: bytes.byteLength, etag: key, contentType: "application/octet-stream" } : null;
    },
    async delete(key) {
      objects.delete(key);
    },
    async copy(source, destination) {
      const bytes = objects.get(source);
      if (!bytes) throw new Error(`missing test object ${source}`);
      objects.set(destination, bytes.slice());
    },
  };

  beforeAll(async () => {
    pool = await getTestPool();
    teamId = randomUUID();
    otherTeamId = randomUUID();
    userId = randomUUID();
    projectId = randomUUID();
    flagOffProjectId = randomUUID();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'video writes', $2), ($3, 'other', $4)`, [
      teamId,
      `video-writes-${teamId}`,
      otherTeamId,
      `video-writes-other-${otherTeamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id)
       VALUES ($1, $2, 'x', 'Video Writer', $3)`,
      [userId, `video-writes-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, kind, status, created_by)
       VALUES ($1, $2, 'Video write project', $3, 'standard', 'active', $4),
              ($5, $2, 'Flag-off video write project', $6, 'standard', 'active', $4)`,
      [
        projectId,
        teamId,
        `video-write-project-${projectId}`,
        userId,
        flagOffProjectId,
        `video-write-off-${flagOffProjectId}`,
      ],
    );
    await pool.query(
      `INSERT INTO project_workspace_rollout_state
         (project_id, operation_id, cohort_key, origin, state, enabled_at)
       VALUES ($1, $2, 'test', 'migrated_project', 'enabled', NOW())`,
      [projectId, randomUUID()],
    );
    await pool.query(`UPDATE projects SET workspace_model_enabled = TRUE WHERE id = $1`, [projectId]);
    auth = {
      userId,
      email: "video-writes@test.local",
      name: "Video Writer",
      userRole: "user",
      sessionToken: "token",
      teamId,
      teamName: "video writes",
      teamRole: "member",
    };
  });

  afterAll(async () => {
    await rm(resolveProjectWorkspacePath(projectId), { recursive: true, force: true });
    await pool.query(`DELETE FROM projects WHERE id = ANY($1)`, [[projectId, flagOffProjectId]]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1)`, [[teamId, otherTeamId]]);
  });

  test("workspace-enabled projects save compositions and exports through the canonical writer", async () => {
    const routes = createProjectVideoWriteRoutes({ pool, storage });
    const saved = await mount(
      routes.putComposition,
      auth,
    )(compositionRequest(projectId, '{"schema_version":1,"composition":{"tracks":[],"items":{},"assets":{}}}'));
    expect(saved.status).toBe(200);
    const savedBody = (await saved.json()) as { file_id: string; version_id: string };
    expect(savedBody.file_id).toBeTruthy();
    expect(savedBody.version_id).toBeTruthy();

    const exported = await mount(
      routes.postExport,
      auth,
    )(
      new Request(`http://localhost/projects/${projectId}/video/export`, {
        method: "POST",
        headers: {
          "Content-Type": "video/mp4",
          "X-Video-Source-Receipt": JSON.stringify({
            composition_version_id: savedBody.version_id,
            assets: [],
            expected_version_id: null,
          }),
        },
        body: new Blob([new Uint8Array([0, 1, 2, 3])]),
      }),
    );
    expect(exported.status).toBe(200);
    expect(await exported.json()).toEqual({
      file_id: expect.any(String),
      path: "video/renders/final.mp4",
      version_id: expect.any(String),
    });

    const uploaded = await mount(
      routes.postAsset,
      auth,
    )(assetRequest(projectId, new Blob([new Uint8Array([5, 6, 7])], { type: "image/png" }), "../frame.png"));
    expect(uploaded.status).toBe(200);
    const uploadedBody = (await uploaded.json()) as {
      file_id: string;
      version_id: string;
      path: string;
      storage_path: string;
    };
    expect(uploadedBody).toEqual({
      file_id: expect.any(String),
      version_id: expect.any(String),
      path: expect.stringMatching(/^video\/assets\/uploads\/[0-9a-f]{8}-frame\.png$/),
      storage_path: expect.any(String),
    });

    const uploadedFile = await pool.query<{
      name: string;
      leaf_folder: string;
      parent_folder: string;
      root_folder: string;
    }>(
      `SELECT pf.name,
              leaf.name AS leaf_folder,
              parent.name AS parent_folder,
              root.name AS root_folder
         FROM project_files pf
         JOIN project_folders leaf ON leaf.id = pf.parent_folder_id
         JOIN project_folders parent ON parent.id = leaf.parent_folder_id
         JOIN project_folders root ON root.id = parent.parent_folder_id
        WHERE pf.id = $1 AND pf.project_id = $2 AND pf.deleted_at IS NULL`,
      [uploadedBody.file_id, projectId],
    );
    expect(uploadedFile.rows[0]).toEqual({
      name: expect.stringMatching(/^[0-9a-f]{8}-frame\.png$/),
      leaf_folder: "uploads",
      parent_folder: "assets",
      root_folder: "video",
    });

    const files = await pool.query<{ path: string }>(
      `SELECT CASE WHEN pf.name = 'composition.json' THEN 'video/composition.json' ELSE 'video/renders/final.mp4' END AS path
         FROM project_files pf
        WHERE pf.project_id = $1 AND pf.name IN ('composition.json', 'final.mp4') AND pf.deleted_at IS NULL`,
      [projectId],
    );
    expect(files.rows.map((row) => row.path).sort()).toEqual(["video/composition.json", "video/renders/final.mp4"]);
  });

  test("task-mode projects preserve their roots and reject manual project writes", async () => {
    const routes = createProjectVideoWriteRoutes({ pool, storage });
    const response = await mount(
      routes.putComposition,
      auth,
    )(compositionRequest(flagOffProjectId, '{"schema_version":1}'));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "PROJECT_WORKSPACE_WRITE_UNAVAILABLE" });
  });

  test("rejects a stale composition version with the video-specific conflict code", async () => {
    const routes = createProjectVideoWriteRoutes({ pool, storage });
    const response = await mount(
      routes.putComposition,
      auth,
    )(compositionRequest(projectId, '{"schema_version":1,"changed":true}', randomUUID()));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "VIDEO_COMPOSITION_VERSION_CONFLICT" });
  });

  test("a foreign-team caller without a project grant gets 404 and writes nothing", async () => {
    const routes = createProjectVideoWriteRoutes({ pool, storage });
    const foreignAuth = { ...auth, userId: randomUUID(), teamId: otherTeamId };
    const response = await mount(
      routes.putComposition,
      foreignAuth,
    )(compositionRequest(projectId, '{"schema_version":1,"composition":{"tracks":[],"items":{},"assets":{}}}'));
    expect(response.status).toBe(404);
    const assetResponse = await mount(routes.postAsset, foreignAuth)(assetRequest(projectId));
    expect(assetResponse.status).toBe(404);
  });

  test("rejects empty export bytes", async () => {
    const routes = createProjectVideoWriteRoutes({ pool, storage });
    const response = await mount(
      routes.postExport,
      auth,
    )(
      new Request(`http://localhost/projects/${projectId}/video/export`, {
        method: "POST",
        headers: { "Content-Type": "video/mp4" },
        body: new Blob([]),
      }),
    );
    expect(response.status).toBe(400);
  });

  test("rejects composition content over the cap", async () => {
    const routes = createProjectVideoWriteRoutes({ pool, storage });
    const response = await mount(
      routes.putComposition,
      auth,
    )(compositionRequest(projectId, JSON.stringify({ value: "x".repeat(VIDEO_COMPOSITION_MAX_BYTES) })));
    expect(response.status).toBe(413);
  });
});
