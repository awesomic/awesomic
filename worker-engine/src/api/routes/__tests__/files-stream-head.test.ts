import { describe, expect, test } from "bun:test";
import type { ProjectAccessContext } from "@/api/middleware/project-access.ts";
import { createRouteDispatcher } from "@/api/route-registry.ts";
import { createFileContentHandlers } from "@/api/routes/files-content-handlers.ts";
import type { FileRow } from "@/api/routes/files-helpers.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";
import type { StorageDriver } from "@/storage/index.ts";

const FILE_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const VERSION_ID = "33333333-3333-4333-8333-333333333333";

function projectAccess(): ProjectAccessContext {
  return {
    userId: "user-1",
    email: "owner@example.com",
    name: "Owner",
    userRole: "user",
    sessionToken: "token",
    teamId: "team-1",
    teamName: "Team",
    teamRole: "owner",
    projectId: PROJECT_ID,
    projectTeamId: "team-1",
    projectRole: "owner",
    projectVisibility: "team",
    projectDefaultAccess: "edit",
  } as ProjectAccessContext;
}

function headDispatcher(versionExists = true, fileOverrides: Partial<FileRow> = {}) {
  let storageReads = 0;
  const reads: Array<{ path: string; range: unknown }> = [];
  const queries: unknown[][] = [];
  const storage: StorageDriver = {
    kind: "local",
    put: async () => ({ etag: "etag" }),
    copy: async () => {},
    head: async () => null,
    getStream: async (path, range) => {
      storageReads += 1;
      reads.push({ path, range });
      return new Response("video bytes").body as ReadableStream;
    },
    delete: async () => {},
  };
  const file = {
    id: FILE_ID,
    project_id: PROJECT_ID,
    name: "take.mp4",
    mime_type: "video/mp4",
    size_bytes: 1_600_000,
    storage_path: "teams/team-1/projects/project-1/files/file-1/v1.mp4",
    upload_status: "active",
    deleted_at: null,
    ...fileOverrides,
  } as FileRow;
  const handlers = createFileContentHandlers({
    pool: {
      query: async (_sql: string, params: unknown[]) => {
        queries.push(params);
        return { rows: versionExists ? [{ storage_path: "pinned.mp4", size_bytes: "11" }] : [] };
      },
    } as never,
    fileIdFromUrl: () => FILE_ID,
    versionNumberFromUrl: () => 1,
    loadFile: async () => file,
    storage,
  });
  const entries = buildServerRouteEntries({
    wrappedStreamFile: (req: Request) => handlers.stream(req, projectAccess()),
  } as never).filter((entry) => entry && entry.id === "files.stream");
  const dispatcher = createRouteDispatcher({
    entries,
    requireAuth: true,
    hasAuthCredential: (req) => req.headers.has("Authorization"),
    unauthorizedResponse: () => new Response(null, { status: 401 }),
  });
  return { dispatcher, handlers, reads, queries, storageReads: () => storageReads };
}

describe("HEAD /files/:id/stream", () => {
  test("returns authenticated file metadata without a response body or storage read", async () => {
    const { dispatcher, storageReads } = headDispatcher();
    const response = await dispatcher.handle(
      new Request(`http://studio.test/files/${FILE_ID}/stream`, {
        method: "HEAD",
        headers: { Authorization: "Bearer token" },
      }),
    );

    expect(response?.status).toBe(200);
    expect(response?.headers.get("Content-Length")).toBe("1600000");
    expect(response?.headers.get("Content-Type")).toBe("video/mp4");
    expect(response?.headers.get("Accept-Ranges")).toBe("bytes");
    expect((await response?.arrayBuffer())?.byteLength).toBe(0);
    expect(storageReads()).toBe(0);
  });

  test("rejects an unauthenticated probe", async () => {
    const { dispatcher, storageReads } = headDispatcher();
    const response = await dispatcher.handle(
      new Request(`http://studio.test/files/${FILE_ID}/stream`, { method: "HEAD" }),
    );

    expect(response?.status).toBe(401);
    expect(storageReads()).toBe(0);
  });

  test("a pinned HEAD uses that version's size, not the current file", async () => {
    const { handlers, storageReads, queries } = headDispatcher();
    const response = await handlers.stream(
      new Request(`http://studio.test/files/${FILE_ID}/stream?video_version=${VERSION_ID}`, { method: "HEAD" }),
      projectAccess(),
    );
    expect(response.headers.get("Content-Length")).toBe("11");
    expect(queries).toEqual([[FILE_ID, VERSION_ID]]);
    expect(storageReads()).toBe(0);
  });

  test("pinned GET and range read immutable bytes after the current file moves", async () => {
    const { handlers, reads } = headDispatcher();
    const url = `http://studio.test/files/${FILE_ID}/stream?video_version=${VERSION_ID}`;
    const full = await handlers.stream(new Request(url), projectAccess());
    expect(await full.text()).toBe("video bytes");
    const range = await handlers.stream(new Request(url, { headers: { Range: "bytes=1-3" } }), projectAccess());
    expect(range.status).toBe(206);
    expect(range.headers.get("Content-Range")).toBe("bytes 1-3/11");
    expect(reads).toEqual([
      { path: "pinned.mp4", range: undefined },
      { path: "pinned.mp4", range: { start: 1, end: 3 } },
    ]);
  });

  test("a suffix range reads the trailing bytes a player asks for", async () => {
    const { handlers, reads } = headDispatcher();
    const url = `http://studio.test/files/${FILE_ID}/stream?video_version=${VERSION_ID}`;
    const suffix = await handlers.stream(new Request(url, { headers: { Range: "bytes=-4" } }), projectAccess());
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("Content-Range")).toBe("bytes 7-10/11");
    expect(suffix.headers.get("Content-Length")).toBe("4");
    expect(reads).toEqual([{ path: "pinned.mp4", range: { start: 7, end: 10 } }]);
  });

  test("unknown or malformed versions never fall through to current bytes", async () => {
    const { handlers, storageReads } = headDispatcher(false);
    for (const version of [VERSION_ID, "bad", ""]) {
      await expect(
        handlers.stream(
          new Request(`http://studio.test/files/${FILE_ID}/stream?video_version=${version}`),
          projectAccess(),
        ),
      ).rejects.toThrow();
    }
    expect(storageReads()).toBe(0);
  });

  test("duplicate version selectors cannot choose ambiguous bytes", async () => {
    const { handlers, storageReads, queries } = headDispatcher();
    await expect(
      handlers.stream(
        new Request(
          `http://studio.test/files/${FILE_ID}/stream?video_version=${VERSION_ID}&video_version=${VERSION_ID}`,
        ),
        projectAccess(),
      ),
    ).rejects.toThrow("Only one video file version");
    expect(queries).toEqual([]);
    expect(storageReads()).toBe(0);
  });

  test("a version pin cannot bypass current file access or lifecycle admission", async () => {
    for (const overrides of [
      { project_id: "another-project" },
      { deleted_at: new Date() },
      { upload_status: "pending" },
    ]) {
      const { handlers, storageReads, queries } = headDispatcher(true, overrides as Partial<FileRow>);
      await expect(
        handlers.stream(
          new Request(`http://studio.test/files/${FILE_ID}/stream?video_version=${VERSION_ID}`),
          projectAccess(),
        ),
      ).rejects.toThrow();
      expect(queries).toEqual([]);
      expect(storageReads()).toBe(0);
    }
  });
});
