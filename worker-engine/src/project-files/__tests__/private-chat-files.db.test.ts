import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { collectAccountDeletionStoragePaths } from "@/account-deletion/storage-cleanup.ts";
import { NO_WORKSPACE_IGNORE_RULES } from "@/agent/workspace-ignore-rules.ts";
import { listProjectFileSeedPages } from "@/agent/workspace-seed-listing.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createFilesRoutes } from "@/api/routes/files.ts";
import { createFilesArchiveRoutes } from "@/api/routes/files-archive.ts";
import { dmKey } from "@/chat/dm.ts";
import { deleteChatMessage, listChatMessages, sendChatMessage } from "@/chat/messages.ts";
import {
  listDeletedProjectFilesPageForAgent,
  listProjectTreeForAgent,
} from "@/project-files/agent-project-file-organize.ts";
import { listProjectFilesForAgent, type ProjectFileSyncScope } from "@/project-files/agent-project-file-sync.ts";
import { PROJECT_FILES_PROXY_PREFIX } from "@/project-files/agent-project-file-sync-contract.ts";
import { runPrivateChatFileSweep } from "@/project-files/private-chat-file-retention.ts";
import { PRIVATE_CHAT_FILE_STATUS } from "@/project-files/private-chat-files.ts";
import { loadProjectStorageUsage } from "@/project-files/project-storage-usage.ts";
import { runUploadChunkWorkerOnce } from "@/project-files/upload-chunk-worker.ts";
import { handleProjectFileStream, issueProjectFileStreamToken } from "@/sandbox/proxy/project-file-stream.ts";
import { handleProjectFilesProxy } from "@/sandbox/proxy/project-files.ts";
import { getStorageDriver, resetStorageDriverForTesting, type StorageDriver } from "@/storage/index.ts";

const DB_AVAILABLE = await isDbReachable();

/** The HTTP status a route answers with, whether it returns a response or throws a typed error. */
async function statusOf(call: () => Promise<Response>): Promise<number | undefined> {
  try {
    return (await call()).status;
  } catch (error) {
    return (error as { statusCode?: number }).statusCode;
  }
}

// User job: two people in a direct message share a file; both can open it, nobody else can
// see it — not a teammate who owns the project it is stored in, not the Files list or search,
// not an agent working in that project.
describe.skipIf(!DB_AVAILABLE)("files attached in a direct message stay private to its two members", () => {
  let pool: PgPool;
  let storage: StorageDriver;
  let storageRoot = "";
  const previousStorageRoot = process.env.PROJECTS_STORAGE_ROOT;
  const ids = {
    team: randomUUID(),
    sender: randomUUID(),
    peer: randomUUID(),
    owner: randomUUID(),
    dm: randomUUID(),
    otherDm: randomUUID(),
    group: randomUUID(),
    groupProject: randomUUID(),
    agentTask: randomUUID(),
  };
  let inbox = "";
  let fileId = "";
  let routes: ReturnType<typeof createFilesRoutes>;
  const bytes = Buffer.from("%PDF-1.4 private brief");
  const ctx = (userId: string): AuthContext => ({
    userId,
    email: `${userId}@dm-files.test`,
    name: userId === ids.sender ? "Sender" : userId === ids.peer ? "Peer" : "Owner",
    userRole: "user",
    sessionToken: "test",
    teamId: ids.team,
    teamName: "DM files",
    teamRole: userId === ids.owner ? "owner" : "member",
  });
  const agentScope = (): ProjectFileSyncScope => ({
    sessionId: null,
    taskId: ids.agentTask,
    teamId: ids.team,
    projectId: inbox,
    actorUserId: ids.owner,
    actorUserRole: "user",
    actorTeamRole: "owner",
  });

  async function upload(as: string, chatId: string, extra: Record<string, unknown> = {}): Promise<Response> {
    return routes.uploadInit(
      new Request("http://x/files/upload-init", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          name: "Q4 brief.pdf",
          mime_type: "application/pdf",
          size_bytes: bytes.byteLength,
          idempotency_key: randomUUID(),
          ...extra,
        }),
      }),
      ctx(as),
    );
  }
  /** The error a route answers with, as the client sees it. */
  async function errorOf(call: () => Promise<Response>): Promise<{ status?: number; code?: string; message: string }> {
    try {
      const response = await call();
      return { status: response.status, message: await response.text() };
    } catch (error) {
      const e = error as { statusCode?: number; code?: string; message: string };
      return { status: e.statusCode, code: e.code, message: e.message };
    }
  }
  const fileRequest = (suffix: string) => new Request(`http://x/files/${fileId}${suffix}`);

  beforeAll(async () => {
    pool = await getTestPool();
    // Uploads and byte reads share one local store in a throwaway directory.
    storageRoot = await mkdtemp(join(tmpdir(), "dm-files-"));
    process.env.PROJECTS_STORAGE_ROOT = storageRoot;
    resetStorageDriverForTesting();
    storage = getStorageDriver();
    routes = createFilesRoutes(pool, { storage });
    await pool.query("INSERT INTO teams(id,name,slug,feature_flags) VALUES($1,'DM files',$2,$3)", [
      ids.team,
      `dm-files-${ids.team}`,
      JSON.stringify({ projects: true, chat_v1: true }),
    ]);
    for (const user of [ids.sender, ids.peer, ids.owner]) {
      await pool.query("INSERT INTO users(id,email,name,team_id) VALUES($1,$2,'Person',$3)", [
        user,
        `${user}@dm-files.test`,
        ids.team,
      ]);
      await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,$3)", [
        ids.team,
        user,
        user === ids.owner ? "owner" : "member",
      ]);
    }
    // The team trigger creates the inbox project DM files are stored in.
    inbox = (await pool.query<{ id: string }>("SELECT id FROM projects WHERE team_id=$1 AND kind='inbox'", [ids.team]))
      .rows[0]?.id as string;
    await pool.query(
      "INSERT INTO projects(id,team_id,name,slug,created_by,visibility) VALUES($1,$2,'Launch',$4,$3,'team')",
      [ids.groupProject, ids.team, ids.owner, `launch-${ids.groupProject}`],
    );
    await pool.query(
      `INSERT INTO tasks(id,team_id,kind,title,created_by,dm_key) VALUES
         ($1,$3,'dm',NULL,$4,$6),($2,$3,'dm',NULL,$5,$7)`,
      [ids.dm, ids.otherDm, ids.team, ids.sender, ids.owner, dmKey(ids.sender, ids.peer), dmKey(ids.owner, ids.sender)],
    );
    await pool.query(
      `INSERT INTO tasks(id,team_id,project_id,kind,title,created_by) VALUES ($1,$2,$3,'group_chat','Launch',$4)`,
      [ids.group, ids.team, ids.groupProject, ids.owner],
    );
    await pool.query(
      `INSERT INTO task_members(task_id,user_id,role,joined_at) VALUES
         ($1,$2,'owner',NOW()),($1,$3,'member',NOW()),
         ($4,$5,'owner',NOW()),($4,$2,'member',NOW()),
         ($6,$5,'owner',NOW()),($6,$2,'member',NOW()),($6,$3,'member',NOW())`,
      [ids.dm, ids.sender, ids.peer, ids.otherDm, ids.owner, ids.group],
    );
  });

  afterAll(async () => {
    if (previousStorageRoot === undefined) delete process.env.PROJECTS_STORAGE_ROOT;
    else process.env.PROJECTS_STORAGE_ROOT = previousStorageRoot;
    resetStorageDriverForTesting();
    if (storageRoot) await rm(storageRoot, { recursive: true, force: true });
    if (!pool) return;
    await pool.query("DELETE FROM chat_messages WHERE task_id=ANY($1::uuid[])", [[ids.dm, ids.otherDm, ids.group]]);
    await pool.query("DELETE FROM project_file_upload_sessions WHERE project_id=ANY($1::uuid[])", [
      [inbox, ids.groupProject],
    ]);
    await pool.query("DELETE FROM project_files WHERE project_id=ANY($1::uuid[])", [[inbox, ids.groupProject]]);
    await pool.query("DELETE FROM tasks WHERE id=ANY($1::uuid[])", [[ids.dm, ids.otherDm, ids.group]]);
    await pool.query("DELETE FROM projects WHERE team_id=$1", [ids.team]);
    await pool.query("DELETE FROM memberships WHERE team_id=$1", [ids.team]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [[ids.sender, ids.peer, ids.owner]]);
    await pool.query("DELETE FROM teams WHERE id=$1", [ids.team]);
  });

  test("a DM member uploads a file privately into the DM", async () => {
    const init = await upload(ids.sender, ids.dm);
    expect(init.status).toBe(201);
    fileId = ((await init.json()) as { file_id: string }).file_id;
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const chunk = await routes.uploadChunk(
      new Request(`http://x/files/${fileId}/upload-chunks/0`, {
        method: "PUT",
        headers: {
          "content-length": String(bytes.byteLength),
          "x-upload-offset": "0",
          "x-chunk-sha256": checksum,
        },
        body: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      }),
      ctx(ids.sender),
    );
    expect(chunk.status).toBe(200);
    const queued = await routes.uploadChunkComplete(
      new Request(`http://x/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
      ctx(ids.sender),
    );
    expect(queued.status).toBe(202);
    await runUploadChunkWorkerOnce(pool, storage);
    const status = await routes.uploadChunkStatus(fileRequest("/upload-chunks"), ctx(ids.sender));
    expect(await status.json()).toMatchObject({ state: "ready", file: { id: fileId, name: "Q4 brief.pdf" } });

    const row = (
      await pool.query(
        "SELECT project_id, private_chat_id, private_chat_file_name, upload_status, name, current_version_id, metadata FROM project_files WHERE id=$1",
        [fileId],
      )
    ).rows[0];
    expect(row).toMatchObject({
      project_id: inbox,
      private_chat_id: ids.dm,
      upload_status: PRIVATE_CHAT_FILE_STATUS,
      current_version_id: null,
    });
    // Stored under a random key, not the file id, so its name cannot be probed from the id.
    expect(row.name).toMatch(/^[0-9a-f-]{36}\.pdf$/);
    expect(row.name).not.toBe(`${fileId}.pdf`);
    // The original name has its own column (denied to read-only production tooling); metadata carries nothing of it.
    expect(row.private_chat_file_name).toBe("Q4 brief.pdf");
    expect(row.metadata).toEqual({});
  });

  test("a project upload named after the DM file's id keeps its name, so the id reveals nothing", async () => {
    const probe = await routes.uploadInit(
      new Request("http://x/files/upload-init", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          project_id: inbox,
          name: `${fileId}.pdf`,
          mime_type: "application/pdf",
          size_bytes: bytes.byteLength,
          idempotency_key: randomUUID(),
        }),
      }),
      ctx(ids.owner),
    );
    expect(probe.status).toBe(201);
    const probeId = ((await probe.json()) as { file_id: string }).file_id;
    const stored = await pool.query<{ name: string }>("SELECT name FROM project_files WHERE id=$1", [probeId]);
    expect(stored.rows[0]?.name).toBe(`${fileId}.pdf`);
    await pool.query("DELETE FROM project_files WHERE id=$1", [probeId]);
  });

  test("someone outside the DM cannot upload into it, even the team owner", async () => {
    expect(await statusOf(() => upload(ids.owner, ids.dm))).toBe(404);
    expect(await statusOf(() => upload(ids.sender, ids.group))).toBe(404);
    expect(await statusOf(() => upload(ids.sender, ids.dm, { project_id: inbox }))).toBe(400);
    expect(await statusOf(() => upload(ids.sender, ids.dm, { parent_folder_id: randomUUID() }))).toBe(400);
  });

  test("an upload replayed into another DM, or read mid-upload by the peer, is refused", async () => {
    const key = randomUUID();
    const first = await upload(ids.sender, ids.dm, { idempotency_key: key });
    expect(first.status).toBe(201);
    const pending = ((await first.json()) as { file_id: string }).file_id;
    const replay = await upload(ids.sender, ids.dm, { idempotency_key: key });
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as { file_id: string }).file_id).toBe(pending);
    expect(await statusOf(() => upload(ids.sender, ids.otherDm, { idempotency_key: key }))).toBe(409);
    const pendingRequest = (suffix: string) => new Request(`http://x/files/${pending}${suffix}`);
    // The peer is a DM member but not the uploader: the in-flight session is not theirs.
    expect(await statusOf(() => routes.uploadChunkStatus(pendingRequest("/upload-chunks"), ctx(ids.peer)))).toBe(404);
    // Nobody reads bytes that have not finished uploading.
    for (const member of [ids.sender, ids.peer]) {
      expect(await statusOf(() => routes.stream(pendingRequest("/stream"), ctx(member)))).toBe(404);
      expect(await statusOf(() => routes.download(pendingRequest("/download"), ctx(member)))).toBe(404);
    }
  });

  test("both members see the file on the message and can open its bytes", async () => {
    await sendChatMessage(pool, ctx(ids.sender), ids.dm, {
      id: randomUUID(),
      body: "Here is the brief",
      attachments: [{ file_id: fileId }],
    });
    for (const member of [ids.sender, ids.peer]) {
      const { messages } = await listChatMessages(pool, ctx(member), ids.dm);
      expect(messages.at(-1)?.attachments).toEqual([
        { id: fileId, name: "Q4 brief.pdf", mime_type: "application/pdf", size_bytes: bytes.byteLength },
      ]);
      for (const route of [routes.stream, routes.download]) {
        const response = await route(fileRequest(route === routes.stream ? "/stream" : "/download"), ctx(member));
        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
      }
      const meta = await routes.getFile(fileRequest(""), ctx(member));
      expect(((await meta.json()) as { file: { name: string } }).file.name).toBe("Q4 brief.pdf");
    }
    const download = await routes.download(fileRequest("/download"), ctx(ids.peer));
    expect(download.headers.get("Content-Disposition")).toContain("Q4%20brief.pdf");
  });

  test("a third person cannot open, download, inspect, version or change it — project access does not count", async () => {
    const third = ctx(ids.owner);
    const attempts: Array<[string, () => Promise<Response>]> = [
      ["stream", () => routes.stream(fileRequest("/stream"), third)],
      ["download", () => routes.download(fileRequest("/download"), third)],
      ["metadata", () => routes.getFile(fileRequest(""), third)],
      ["versions", () => routes.listVersions(fileRequest("/versions"), third)],
      ["version content", () => routes.versionContent(fileRequest("/versions/1/content"), third)],
      ["chunk status", () => routes.uploadChunkStatus(fileRequest("/upload-chunks"), third)],
      [
        "rename",
        () =>
          routes.updateFile(
            new Request(`http://x/files/${fileId}`, { method: "PATCH", body: JSON.stringify({ name: "x.pdf" }) }),
            third,
          ),
      ],
      ["delete", () => routes.deleteFile(new Request(`http://x/files/${fileId}`, { method: "DELETE" }), third)],
    ];
    // Exactly what a file that does not exist answers, so the attempt reveals nothing.
    const missing = await errorOf(() => routes.stream(new Request(`http://x/files/${randomUUID()}/stream`), third));
    expect(missing.status).toBe(404);
    for (const [label, attempt] of attempts) {
      expect({ label, ...(await errorOf(attempt)) }).toEqual({ label, ...missing });
    }
    // Members get no project route either: the file is only reachable as a DM file.
    expect(await statusOf(() => routes.listVersions(fileRequest("/versions"), ctx(ids.sender)))).toBe(404);
  });

  test("the Files list, search, storage use and the zip download of the inbox project do not include it", async () => {
    for (const query of ["", "?q=brief", `?q=${fileId}`]) {
      const listed = await routes.listFiles(new Request(`http://x/projects/${inbox}/files${query}`), ctx(ids.owner));
      expect(((await listed.json()) as { files: Array<{ id: string }> }).files.map((file) => file.id)).not.toContain(
        fileId,
      );
    }
    const usage = await loadProjectStorageUsage(pool, inbox);
    expect(usage.total_bytes ?? 0).toBe(0);
    const archive = createFilesArchiveRoutes(pool, storage).archive;
    const zipped = await statusOf(() =>
      archive(
        new Request(`http://x/projects/${inbox}/files/archive`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ file_ids: [fileId] }),
        }),
        ctx(ids.owner),
      ),
    );
    expect(zipped).toBe(404);
  });

  test("an agent working in the inbox project never sees it", async () => {
    const seeded: string[] = [];
    for await (const page of listProjectFileSeedPages(pool, {
      projectId: inbox,
      priorityProjectFileIds: [fileId],
      ignoreRules: NO_WORKSPACE_IGNORE_RULES,
      fontsOnly: false,
    })) {
      seeded.push(...page.rows.map((row) => row.id));
    }
    expect(seeded).not.toContain(fileId);
    const tree = await listProjectTreeForAgent(pool, agentScope());
    expect(JSON.stringify(tree)).not.toContain(fileId);
    const listed = await listProjectFilesForAgent(pool, agentScope(), { sourceProjectId: inbox, query: "brief" });
    expect(listed.map((file) => file.id)).not.toContain(fileId);
  });

  test("the project VM's byte proxy refuses it under either key shape, even mid-upload, before touching storage", async () => {
    const touched: string[] = [];
    const spy = {
      ...storage,
      head: async (key: string) => {
        touched.push(key);
        return storage.head(key);
      },
      getStream: async (key: string) => {
        touched.push(key);
        return storage.getStream(key);
      },
    } as StorageDriver;
    const stream = (id: string, storageKey: string, sizeBytes: number) =>
      handleProjectFileStream(issueProjectFileStreamToken({ projectId: inbox, fileId: id, storageKey, sizeBytes }), {
        pool,
        storage: spy,
      });
    const sent = (
      await pool.query<{ storage_path: string; size_bytes: string }>(
        "SELECT storage_path, size_bytes FROM project_files WHERE id=$1",
        [fileId],
      )
    ).rows[0];
    if (!sent) throw new Error("the DM file row is missing");
    const versionKey = (id: string) => `teams/${ids.team}/projects/${inbox}/files/${id}/v1.pdf`;
    // A key naming this project and file, and a key that does not: both answer as missing.
    expect((await stream(fileId, versionKey(fileId), Number(sent.size_bytes))).status).toBe(404);
    const uploadKey = `teams/${ids.team}/uploads/${fileId}.pdf`;
    expect((await stream(fileId, uploadKey, Number(sent.size_bytes))).status).toBe(404);
    // The same refusal for the file's real key, through the proxy endpoint a project VM actually calls.
    const viaProxy = await handleProjectFilesProxy(
      new Request(`https://worker.example.com${PROJECT_FILES_PROXY_PREFIX}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${issueProjectFileStreamToken({
            projectId: inbox,
            fileId,
            storageKey: sent.storage_path,
            sizeBytes: Number(sent.size_bytes),
          })}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ action: "stream_file_version" }),
      }),
      { pool, storage: spy },
    );
    expect(viaProxy.status).toBe(404);
    // An upload still in flight is refused the same way under both shapes.
    const inFlight = await makeDmFile("pending", 0);
    const inFlightSize = Buffer.from(`unsent ${inFlight.id}`).byteLength;
    expect((await stream(inFlight.id, versionKey(inFlight.id), inFlightSize)).status).toBe(404);
    expect((await stream(inFlight.id, inFlight.key, inFlightSize)).status).toBe(404);
    expect(touched).toEqual([]);
    // An ordinary file of the same inbox project still streams through the same broker, under either key shape.
    const ordinary = randomUUID();
    const ordinaryKey = `tests/dm-proxy/${ordinary}`;
    for (const key of [ordinaryKey, versionKey(ordinary)]) {
      await storage.put(key, new Blob([bytes]).stream(), {
        contentType: "application/pdf",
        sizeBytes: bytes.byteLength,
      });
    }
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
       VALUES($1,$2,'file','Public brief.pdf','application/pdf',$3,$4,'active',$5)`,
      [ordinary, inbox, bytes.byteLength, ordinaryKey, ids.owner],
    );
    try {
      for (const key of [ordinaryKey, versionKey(ordinary)]) {
        const response = await stream(ordinary, key, bytes.byteLength);
        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
      }
    } finally {
      await pool.query("DELETE FROM project_files WHERE id=ANY($1::uuid[])", [[ordinary, inFlight.id]]);
    }
  });

  test("the file rides only on its own DM: not another DM, not a group", async () => {
    for (const [chatId, sender] of [
      [ids.otherDm, ids.owner],
      [ids.group, ids.owner],
    ] as const) {
      const refused = await sendChatMessage(pool, ctx(sender), chatId, {
        id: randomUUID(),
        body: "forwarding",
        attachments: [{ file_id: fileId }],
      }).catch((error: { code?: string }) => error);
      expect((refused as { code?: string }).code).toBe("INVALID_ATTACHMENT");
    }
  });

  test("a project file cannot ride on a DM message", async () => {
    const projectFile = randomUUID();
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
       VALUES($1,$2,'file','plan.pdf','application/pdf',4,$3,'active',$4)`,
      [projectFile, ids.groupProject, `tests/${projectFile}`, ids.owner],
    );
    const refused = await sendChatMessage(pool, ctx(ids.sender), ids.dm, {
      id: randomUUID(),
      body: "a project file",
      attachments: [{ file_id: projectFile }],
    }).catch((error: { code?: string }) => error);
    expect((refused as { code?: string }).code).toBe("INVALID_ATTACHMENT");
  });

  test("deleting the account that owns the DM collects its files' bytes", async () => {
    const stored = (await pool.query("SELECT storage_path FROM project_files WHERE id=$1", [fileId])).rows[0]
      ?.storage_path as string;
    expect(await collectAccountDeletionStoragePaths(pool, randomUUID(), [], [ids.dm])).toContain(stored);
    expect(await collectAccountDeletionStoragePaths(pool, randomUUID(), [], [ids.otherDm])).not.toContain(stored);
  });

  test("someone removed from the team stops uploading into the DM, as they stop sending in it", async () => {
    const started = await upload(ids.peer, ids.dm);
    expect(started.status).toBe(201);
    const pending = ((await started.json()) as { file_id: string }).file_id;
    await pool.query("DELETE FROM memberships WHERE team_id=$1 AND user_id=$2", [ids.team, ids.peer]);
    try {
      const refused = await sendChatMessage(pool, ctx(ids.peer), ids.dm, {
        id: randomUUID(),
        body: "still here?",
      }).catch((error: { code?: string }) => error);
      expect((refused as { code?: string }).code).toBe("NOT_CONNECTED");
      expect(await statusOf(() => upload(ids.peer, ids.dm))).toBe(404);
      // An upload begun before the removal cannot be finished either, and answers like a missing file.
      const missing = await errorOf(() =>
        routes.uploadChunk(
          new Request(`http://x/files/${randomUUID()}/upload-chunks/0`, { method: "PUT" }),
          ctx(ids.peer),
        ),
      );
      for (const route of [routes.uploadChunk, routes.uploadChunkComplete]) {
        const attempt = await errorOf(() =>
          route(
            new Request(`http://x/files/${pending}/upload-chunks/${route === routes.uploadChunk ? "0" : "complete"}`, {
              method: route === routes.uploadChunk ? "PUT" : "POST",
            }),
            ctx(ids.peer),
          ),
        );
        expect(attempt).toEqual(missing);
      }
    } finally {
      await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,'member')", [ids.team, ids.peer]);
    }
  });

  /** A DM file row with real bytes, `ageDays` old. */
  async function makeDmFile(status: string, ageDays: number, chatId = ids.dm) {
    const id = randomUUID();
    const key = `tests/dm-sweep/${id}`;
    const body = Buffer.from(`unsent ${id}`);
    await storage.put(key, new Blob([body]).stream(), { contentType: "text/plain", sizeBytes: body.byteLength });
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by,
                                 private_chat_id,created_at)
       VALUES($1,$2,'file',$1::uuid::text,'text/plain',$3,$4,$5,$6,$7,NOW() - ($8::integer * INTERVAL '1 day'))`,
      [id, inbox, body.byteLength, key, status, ids.sender, chatId, ageDays],
    );
    return { id, key };
  }

  test("a DM file no message of its DM carries is removed with its bytes after a week; a sent one stays", async () => {
    const unsent = await makeDmFile(PRIVATE_CHAT_FILE_STATUS, 8);
    const stalled = await makeDmFile("pending", 8);
    const failedUpload = await makeDmFile("failed", 8);
    const fresh = await makeDmFile(PRIVATE_CHAT_FILE_STATUS, 1);
    // Named on a message of another DM, or on a message since deleted: neither keeps it.
    const elsewhere = await makeDmFile(PRIVATE_CHAT_FILE_STATUS, 8);
    await pool.query(
      `INSERT INTO chat_messages(id,task_id,author_user_id,body,metadata) VALUES($1,$2,$3,'x',$4::jsonb)`,
      [randomUUID(), ids.otherDm, ids.owner, JSON.stringify({ attachments: [{ file_id: elsewhere.id }] })],
    );
    const unsharedAfterDelete = await makeDmFile(PRIVATE_CHAT_FILE_STATUS, 8);
    const deletedMessage = randomUUID();
    await sendChatMessage(pool, ctx(ids.sender), ids.dm, {
      id: deletedMessage,
      body: "oops",
      attachments: [{ file_id: unsharedAfterDelete.id }],
    });
    await deleteChatMessage(pool, ctx(ids.sender), ids.dm, deletedMessage);
    await pool.query("UPDATE project_files SET created_at=NOW() - INTERVAL '30 days' WHERE id=$1", [fileId]);
    const sentKey = (await pool.query("SELECT storage_path FROM project_files WHERE id=$1", [fileId])).rows[0]
      ?.storage_path as string;
    // Other suites may leave old DM rows behind: drain until a pass removes nothing.
    for (let pass = 0; pass < 10 && (await runPrivateChatFileSweep(pool, storage)).removed > 0; pass += 1);
    const gone = [unsent, stalled, failedUpload, elsewhere, unsharedAfterDelete];
    const left = await pool.query<{ id: string; metadata: Record<string, unknown> }>(
      "SELECT id::text, metadata FROM project_files WHERE id=ANY($1::uuid[])",
      [[...gone.map((file) => file.id), fresh.id, fileId]],
    );
    expect(left.rows.map((row) => row.id).sort()).toEqual([fresh.id, fileId].sort());
    for (const file of gone) expect(await storage.head(file.key)).toBeNull();
    expect(await storage.head(fresh.key)).not.toBeNull();
    expect(await storage.head(sentKey)).not.toBeNull();
    // The sent file is marked once, so later passes never re-check it against the DM's messages.
    expect(left.rows.find((row) => row.id === fileId)?.metadata).toMatchObject({ sent: true });
  });

  test("deleting the message of a file the sweep already marked sent removes the file on the next pass", async () => {
    const file = await makeDmFile(PRIVATE_CHAT_FILE_STATUS, 8);
    const kept = await makeDmFile(PRIVATE_CHAT_FILE_STATUS, 8);
    const messageId = randomUUID();
    await sendChatMessage(pool, ctx(ids.sender), ids.dm, {
      id: messageId,
      body: "contract",
      attachments: [{ file_id: file.id }, { file_id: kept.id }],
    });
    // The same file on a second, live message keeps it after the first is deleted.
    await sendChatMessage(pool, ctx(ids.sender), ids.dm, {
      id: randomUUID(),
      body: "again",
      attachments: [{ file_id: kept.id }],
    });
    for (let pass = 0; pass < 10 && (await runPrivateChatFileSweep(pool, storage)).removed > 0; pass += 1);
    const marked = await pool.query<{ id: string; metadata: Record<string, unknown> }>(
      "SELECT id::text, metadata FROM project_files WHERE id=ANY($1::uuid[])",
      [[file.id, kept.id]],
    );
    for (const row of marked.rows) expect(row.metadata).toMatchObject({ sent: true });

    await deleteChatMessage(pool, ctx(ids.sender), ids.dm, messageId);
    for (let pass = 0; pass < 10 && (await runPrivateChatFileSweep(pool, storage)).removed > 0; pass += 1);
    const left = await pool.query<{ id: string }>("SELECT id::text FROM project_files WHERE id=ANY($1::uuid[])", [
      [file.id, kept.id],
    ]);
    expect(left.rows.map((row) => row.id)).toEqual([kept.id]);
    expect(await storage.head(file.key)).toBeNull();
    expect(await storage.head(kept.key)).not.toBeNull();
  });

  test("deleting a message while a sweep holds its file still clears the mark that sweep writes", async () => {
    const file = await makeDmFile(PRIVATE_CHAT_FILE_STATUS, 8);
    const messageId = randomUUID();
    await sendChatMessage(pool, ctx(ids.sender), ids.dm, {
      id: messageId,
      body: "race",
      attachments: [{ file_id: file.id }],
    });
    // A sweep that saw the message live holds the row and is about to mark it sent.
    const sweep = await pool.connect();
    try {
      await sweep.query("BEGIN");
      await sweep.query("SELECT set_config('somic.workspace_sync_projection', 'on', true)");
      await sweep.query("SELECT id FROM project_files WHERE id=$1 FOR UPDATE", [file.id]);
      const deleting = deleteChatMessage(pool, ctx(ids.sender), ids.dm, messageId);
      // Give the delete time to reach the file row and wait on the sweep's lock.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await sweep.query(
        "UPDATE project_files SET metadata = COALESCE(metadata, '{}'::jsonb) || '{\"sent\": true}'::jsonb WHERE id=$1",
        [file.id],
      );
      await sweep.query("COMMIT");
      await deleting;
    } finally {
      sweep.release();
    }
    const row = await pool.query<{ metadata: Record<string, unknown> }>(
      "SELECT metadata FROM project_files WHERE id=$1",
      [file.id],
    );
    expect(row.rows[0]?.metadata).not.toHaveProperty("sent");
    for (let pass = 0; pass < 10 && (await runPrivateChatFileSweep(pool, storage)).removed > 0; pass += 1);
    expect((await pool.query("SELECT 1 FROM project_files WHERE id=$1", [file.id])).rowCount).toBe(0);
  });

  test("a message sent after the claim's snapshot keeps its file: the sweep re-checks before deleting", async () => {
    const file = await makeDmFile(PRIVATE_CHAT_FILE_STATUS, 8);
    const messageId = randomUUID();
    let claimed = false;
    // Lands the carrying message right after the claim commits, as a send that the claim's
    // snapshot missed would.
    const racingPool = new Proxy(pool, {
      get(target, key) {
        if (key === "connect")
          return async () => {
            const db = await target.connect();
            return new Proxy(db, {
              get(client, property) {
                if (property === "query")
                  return async (sql: unknown, ...args: unknown[]) => {
                    const result = await (client.query as (...values: unknown[]) => unknown).call(client, sql, ...args);
                    if (typeof sql === "string" && sql.includes("SET purge_started_at = NOW()")) claimed = true;
                    if (claimed && sql === "COMMIT") {
                      claimed = false;
                      await target.query(
                        "INSERT INTO chat_messages(id,task_id,author_user_id,body,metadata) VALUES($1,$2,$3,'late',$4::jsonb)",
                        [messageId, ids.dm, ids.sender, JSON.stringify({ attachments: [{ file_id: file.id }] })],
                      );
                    }
                    return result;
                  };
                const value = Reflect.get(client, property, client);
                return typeof value === "function" ? value.bind(client) : value;
              },
            });
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as PgPool;
    for (let pass = 0; pass < 10 && (await runPrivateChatFileSweep(racingPool, storage)).removed > 0; pass += 1);
    const row = (await pool.query("SELECT metadata, purge_started_at FROM project_files WHERE id=$1", [file.id]))
      .rows[0] as { metadata: Record<string, unknown>; purge_started_at: string | null } | undefined;
    expect(row?.metadata).toMatchObject({ sent: true });
    expect(row?.purge_started_at).toBeNull();
    expect(await storage.head(file.key)).not.toBeNull();
  });

  test("an upload the sweep has claimed never settles into a file", async () => {
    const init = await upload(ids.sender, ids.dm);
    const pending = ((await init.json()) as { file_id: string }).file_id;
    const checksum = createHash("sha256").update(bytes).digest("hex");
    await routes.uploadChunk(
      new Request(`http://x/files/${pending}/upload-chunks/0`, {
        method: "PUT",
        headers: { "content-length": String(bytes.byteLength), "x-upload-offset": "0", "x-chunk-sha256": checksum },
        body: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      }),
      ctx(ids.sender),
    );
    const queued = await routes.uploadChunkComplete(
      new Request(`http://x/files/${pending}/upload-chunks/complete`, { method: "POST", body: "{}" }),
      ctx(ids.sender),
    );
    expect(queued.status).toBe(202);
    await pool.query("UPDATE project_files SET purge_started_at=NOW() WHERE id=$1", [pending]);
    // Earlier tests may leave queued work: drain the queue so this upload is surely processed.
    for (let step = 0; step < 20 && (await runUploadChunkWorkerOnce(pool, storage)); step += 1);
    const row = (await pool.query("SELECT upload_status, storage_path FROM project_files WHERE id=$1", [pending]))
      .rows[0] as { upload_status: string; storage_path: string | null };
    expect(row.upload_status).not.toBe(PRIVATE_CHAT_FILE_STATUS);
  });

  test("a file the sweep claims mid-send is not attached: the send waits on it, then refuses it", async () => {
    const file = await makeDmFile(PRIVATE_CHAT_FILE_STATUS, 0);
    const sweep = await pool.connect();
    try {
      await sweep.query("BEGIN");
      await sweep.query("SELECT id FROM project_files WHERE id=$1 FOR UPDATE", [file.id]);
      await sweep.query("UPDATE project_files SET purge_started_at=NOW() WHERE id=$1", [file.id]);
      // The send's preflight still sees the file unclaimed; its insert waits on the row lock.
      const messageId = randomUUID();
      const sending = sendChatMessage(pool, ctx(ids.sender), ids.dm, {
        id: messageId,
        body: "late",
        attachments: [{ file_id: file.id }],
      }).catch((error: { code?: string }) => error);
      await Bun.sleep(200);
      await sweep.query("COMMIT");
      expect(((await sending) as { code?: string }).code).toBe("INVALID_ATTACHMENT");
      expect((await pool.query("SELECT 1 FROM chat_messages WHERE id=$1", [messageId])).rows).toHaveLength(0);
    } finally {
      await sweep.query("ROLLBACK").catch(() => undefined);
      sweep.release();
    }
  });

  test("an agent's list of deleted project files never shows a DM file", async () => {
    const deleted = randomUUID();
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by,
                                 private_chat_id,deleted_at)
       VALUES($1,$2,'file',$1::uuid::text,'application/pdf',1,$3,$4,$5,$6,NOW())`,
      [deleted, inbox, `tests/${deleted}`, PRIVATE_CHAT_FILE_STATUS, ids.sender, ids.dm],
    );
    const page = await listDeletedProjectFilesPageForAgent(pool, agentScope());
    expect(JSON.stringify(page)).not.toContain(deleted);
  });

  test("a member who left the DM loses access", async () => {
    await pool.query("UPDATE task_members SET left_at=NOW() WHERE task_id=$1 AND user_id=$2", [ids.dm, ids.peer]);
    expect(await statusOf(() => routes.stream(fileRequest("/stream"), ctx(ids.peer)))).toBe(404);
  });

  test("the schema refuses a DM row that would turn into an ordinary project file", async () => {
    const refused = await pool
      .query("UPDATE project_files SET upload_status='active' WHERE id=$1", [fileId])
      .catch((error: { constraint?: string }) => error);
    expect((refused as { constraint?: string }).constraint).toBe("project_files_private_chat_status");
    const orphan = await pool
      .query(
        `INSERT INTO project_files(project_id,kind,name,mime_type,size_bytes,storage_path,upload_status)
         VALUES($1,'file','x.pdf','application/pdf',1,'tests/x','private')`,
        [inbox],
      )
      .catch((error: { constraint?: string }) => error);
    expect((orphan as { constraint?: string }).constraint).toBe("project_files_private_chat_status");
  });
});
