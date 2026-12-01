import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import {
  MOVE_FILES_NAME_TAKEN_REASON,
  PROJECT_FILE_INTERNAL_ACTION_NAMES,
  PROJECT_FILE_ORGANIZE_TOOL_NAMES,
  PROJECT_FILE_SYNC_TOOL_NAMES,
  PROJECT_FILES_PROXY_PREFIX,
} from "@/project-files/agent-project-file-sync-contract.ts";
import { RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION } from "@/runtime/runtime-wire.ts";
import { handleProjectFilesProxy, type ProjectFileWorkspaceMutator } from "@/sandbox/proxy/project-files.ts";
import { issueSandboxToken, revokeSandboxToken } from "@/sandbox/proxy/tokens.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { attestProjectFileWorkspaceMutation } from "../project-files-workspace-attestor.ts";

const taskRoot = await mkdtemp(join(tmpdir(), "project-files-client-"));
process.env.PROJECT_FILES_BROKER_URL = "http://project-files-broker.test";
process.env.PROJECT_FILES_BROKER_TOKEN = "test-token";
process.env.PROJECT_FILES_MUTATION_TOKEN = "mutation-token";
process.env.SOMIC_TASK_CWD = taskRoot;

const { mutateWorkspaceFile, mcpProjectFilesClientServer } = await import("../mcp-project-files-client.ts");
const DB_REACHABLE = await isDbReachable();

const originalFetch = globalThis.fetch;
const bytes = Buffer.from("approved bytes");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const fingerprint = {
  file_id: "11111111-1111-4111-8111-111111111111",
  name: "approved.txt",
  size_bytes: bytes.byteLength,
  sha256,
  current_version: 1,
};

const localHostMutation: ProjectFileWorkspaceMutator = async ({ operation, target, content }) => {
  if (!target.workspacePath || target.sizeBytes === null || !target.sha256) {
    throw new Error("local host mutation authority is incomplete");
  }
  const contentPath = join(taskRoot, `.host-authority-${randomUUID()}`);
  await writeFile(contentPath, content);
  const execute = (nextOperation: "delete" | "restore", expectedIdentity?: { dev: string; ino: string }) =>
    attestProjectFileWorkspaceMutation({
      operation: nextOperation,
      workspaceRoot: taskRoot,
      workspacePath: target.workspacePath as string,
      sizeBytes: target.sizeBytes as number,
      sha256: target.sha256 as string,
      contentPath,
      ...(expectedIdentity ? { expectedIdentity } : {}),
    });
  try {
    const filesystemProof = execute(operation);
    return {
      filesystemProof,
      compensate: async () => {
        if (operation === "delete") execute("restore");
        else execute("delete", filesystemProof.afterIdentity);
      },
      finalize: () => rm(contentPath, { force: true }),
    };
  } catch (error) {
    await rm(contentPath, { force: true });
    throw error;
  }
};

beforeEach(async () => {
  await rm(join(taskRoot, "docs"), { recursive: true, force: true });
  await mkdir(join(taskRoot, "docs"), { recursive: true });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await rm(taskRoot, { recursive: true, force: true });
});

// Tombstone receipts are forwarded to a stubbed broker and never parsed here, but
// they are still written as offsets: an absolute instant is the pattern that aged
// out of the retention window and broke the real restore suites.
const DELETED_AT = new Date(Date.now() - 86_400_000).toISOString();

describe("sandbox project-files conditional mutations", () => {
  test("forwards delete authorization without mutating bytes or supplying filesystem proof", async () => {
    const path = join(taskRoot, "docs", "approved.txt");
    await writeFile(path, bytes);
    const requests = installBrokerResponses([
      preparedDelete(),
      { fileId: fingerprint.file_id, name: fingerprint.name, deletedAt: DELETED_AT },
    ]);

    const result = await mutateWorkspaceFile("delete", fingerprint);

    expect(result.isError).toBeUndefined();
    expect(await readFile(path)).toEqual(bytes);
    expect(requests.map((request) => request.action)).toEqual(["prepare_delete_file", "commit_delete_file"]);
    expect(requests[1]).toMatchObject({
      operation_id: preparedDelete().authorization.operationId,
      receipt: preparedDelete().authorization.receipt,
    });
    expect(requests[1]).not.toHaveProperty("filesystem_proof");
  });

  test("propagates a host delete commit failure without local compensation", async () => {
    const path = join(taskRoot, "docs", "approved.txt");
    await writeFile(path, bytes);
    installBrokerResponses([preparedDelete(), { error: "stale_fingerprint" }], [200, 409]);

    const result = await mutateWorkspaceFile("delete", fingerprint);

    expect(result.isError).toBe(true);
    expect(await readFile(path)).toEqual(bytes);
  });

  test("forwards restore authorization and leaves host mutation ownership at the broker", async () => {
    const path = join(taskRoot, "docs", "approved.txt");
    const requests = installBrokerResponses([preparedRestore(), { fileId: fingerprint.file_id, restored: true }]);

    const result = await mutateWorkspaceFile("restore", {
      file_id: fingerprint.file_id,
      expected_deleted_at: DELETED_AT,
    });

    expect(result.isError).toBeUndefined();
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(requests).toHaveLength(2);
    expect(requests[1]).not.toHaveProperty("filesystem_proof");
  });

  test("an HTML page with a success status fails the delete commit with a named reason", async () => {
    const path = join(taskRoot, "docs", "approved.txt");
    await writeFile(path, bytes);
    let call = 0;
    globalThis.fetch = mock(async () => {
      call += 1;
      return call === 1
        ? Response.json(preparedDelete())
        : new Response(HTML_PAGE, { status: 200, headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;

    const result = await mutateWorkspaceFile("delete", fingerprint);

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "{}")).toMatchObject({
      status: 200,
      message: "The service answered HTTP 200 with an HTML page (text/html) instead of JSON.",
    });
    expect(await readFile(path)).toEqual(bytes);
  });

  test("rejects malformed prepare authority before sending commit", async () => {
    const requests = installBrokerResponses([{ ...preparedDelete(), authorization: null }]);

    const result = await mutateWorkspaceFile("delete", fingerprint);

    expect(result.isError).toBe(true);
    expect(requests.map((request) => request.action)).toEqual(["prepare_delete_file"]);
  });

  test.skipIf(!DB_REACHABLE)(
    "runs the real client through the proxy, descriptor filesystem mutation, and committed DB receipt",
    async () => {
      const pool = await getTestPool();
      const teamId = randomUUID();
      const userId = randomUUID();
      const projectId = randomUUID();
      const taskId = randomUUID();
      const sessionId = randomUUID();
      const turnId = randomUUID();
      const fileId = randomUUID();
      const versionId = randomUUID();
      const path = join(taskRoot, "docs", "approved.txt");
      const genericToken = issueSandboxToken("project-files-client-db", sessionId, undefined, turnId);
      const mutationToken = issueSandboxToken(
        "project-files-client-db",
        sessionId,
        RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION,
        turnId,
      );
      try {
        await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'pf-client', $2)`, [teamId, `pf-${teamId}`]);
        await pool.query(
          `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'pf-client', $3)`,
          [userId, `pf-${userId}@test.local`, teamId],
        );
        // The chat's creator is a member of its team, as every real chat creator is.
        await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'owner')`, [teamId, userId]);
        await pool.query(
          `INSERT INTO projects (id, team_id, name, slug, kind, status, created_by)
           VALUES ($1, $2, 'pf-client', $3, 'standard', 'active', $4)`,
          [projectId, teamId, `pf-${projectId}`, userId],
        );
        await pool.query(
          `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'pf-client', $2, $3, $4)`,
          [taskId, teamId, userId, projectId],
        );
        await pool.query(
          `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
           VALUES ($1, $2, 'claude', $3, 'idle')`,
          [sessionId, taskId, taskRoot],
        );
        // The broker acts as the author of the turn's message.
        await pool.query(
          `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
           VALUES ($1, $2, 1, 'user', 'message', $3::jsonb)`,
          [
            turnId,
            sessionId,
            JSON.stringify({
              type: "message",
              role: "user",
              text: "Delete the approved file",
              author: { id: userId, email: `pf-${userId}@test.local`, name: "pf-client" },
            }),
          ],
        );
        await pool.query(
          `INSERT INTO project_files
             (id, project_id, kind, name, mime_type, size_bytes, storage_path, upload_status, uploaded_by, metadata)
           VALUES ($1, $2, 'file', 'approved.txt', 'text/plain', $3, $4, 'active', $5, $6::jsonb)`,
          [
            fileId,
            projectId,
            bytes.byteLength,
            `projects/${projectId}/${fileId}/v1`,
            userId,
            JSON.stringify({
              source_kind: "agent_write",
              task_id: taskId,
              session_id: sessionId,
              source_path: "docs/approved.txt",
            }),
          ],
        );
        await pool.query(
          `INSERT INTO project_file_versions
             (id, file_id, version_number, storage_path, size_bytes, checksum_sha256, created_by)
           VALUES ($1, $2, 1, $3, $4, $5, $6)`,
          [versionId, fileId, `projects/${projectId}/${fileId}/v1`, bytes.byteLength, sha256, userId],
        );
        await pool.query(`UPDATE project_files SET current_version_id = $1 WHERE id = $2`, [versionId, fileId]);
        await writeFile(path, bytes);
        process.env.PROJECT_FILES_BROKER_TOKEN = genericToken;
        process.env.PROJECT_FILES_MUTATION_TOKEN = mutationToken;
        const storage = {
          kind: "local",
          async getStream() {
            return new ReadableStream({
              start(controller) {
                controller.enqueue(bytes);
                controller.close();
              },
            });
          },
        } as unknown as StorageDriver;
        const denied = await handleProjectFilesProxy(
          new Request(`https://worker.test${PROJECT_FILES_PROXY_PREFIX}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${genericToken}`,
            },
            body: JSON.stringify({
              action: PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile,
              file_id: fileId,
              name: "approved.txt",
              size_bytes: bytes.byteLength,
              sha256,
              current_version: 1,
            }),
          }),
          { pool, storage, rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) } },
        );
        expect(denied.status).toBe(401);
        expect(
          (
            await pool.query<{ count: string }>(
              `SELECT COUNT(*)::text AS count FROM project_file_mutation_operations WHERE file_id = $1`,
              [fileId],
            )
          ).rows[0]?.count,
        ).toBe("0");

        let brokerRequestCount = 0;
        globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
          // Rebuild the dependency object for every request. The prepare and
          // commit halves therefore share no process-local sentinel; only the
          // DB operation ledger survives the simulated broker reload.
          brokerRequestCount += 1;
          return handleProjectFilesProxy(new Request(url, init), {
            pool,
            storage,
            rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) },
            mutateWorkspace: localHostMutation,
          });
        }) as unknown as typeof fetch;

        const result = await mutateWorkspaceFile("delete", {
          file_id: fileId,
          name: "approved.txt",
          size_bytes: bytes.byteLength,
          sha256,
          current_version: 1,
        });

        expect(result.isError).toBeUndefined();
        expect(brokerRequestCount).toBe(2);
        await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
        const durable = await pool.query<{ deleted_at: string | null }>(
          `SELECT deleted_at::text FROM project_files WHERE id = $1`,
          [fileId],
        );
        expect(durable.rows[0]?.deleted_at).not.toBeNull();
        const receipt = await pool.query<{ consumed_at: string | null; filesystem_proof: unknown }>(
          `SELECT consumed_at::text, filesystem_proof FROM project_file_mutation_operations
            WHERE file_id = $1 AND operation = 'delete'`,
          [fileId],
        );
        expect(receipt.rows[0]?.consumed_at).not.toBeNull();
        expect(receipt.rows[0]?.filesystem_proof).toMatchObject({ kind: "workspace_deleted", afterState: "absent" });
      } finally {
        globalThis.fetch = originalFetch;
        process.env.PROJECT_FILES_BROKER_TOKEN = "test-token";
        process.env.PROJECT_FILES_MUTATION_TOKEN = "mutation-token";
        revokeSandboxToken(genericToken);
        revokeSandboxToken(mutationToken);
        await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]).catch(() => undefined);
      }
    },
  );
});

function preparedDelete() {
  return {
    fileId: fingerprint.file_id,
    workspacePath: "docs/approved.txt",
    sizeBytes: bytes.byteLength,
    sha256,
    authorization: {
      operationId: "22222222-2222-4222-8222-222222222222",
      receipt: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_1234567890",
    },
  };
}

function preparedRestore() {
  return { ...preparedDelete(), contentBase64: bytes.toString("base64") };
}

const HTML_PAGE = "<!DOCTYPE html><html><head><title>Sign in</title></head><body>Sign in</body></html>";

describe("sandbox project-files copy", () => {
  test("an HTML page with a success status is an error, not an empty copy", async () => {
    globalThis.fetch = mock(
      async () => new Response(HTML_PAGE, { status: 200, headers: { "content-type": "text/html" } }),
    ) as unknown as typeof fetch;
    const client = new Client({ name: "project-files-copy-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await mcpProjectFilesClientServer.connect(serverTransport);
      await client.connect(clientTransport);

      const result = (await client.callTool({
        name: PROJECT_FILE_SYNC_TOOL_NAMES.copyFiles,
        arguments: { source_project_id: randomUUID(), file_ids: [randomUUID()] },
      })) as { isError?: boolean; content: Array<{ text: string }> };

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).not.toContain("copied");
      expect(JSON.parse(result.content[0]?.text ?? "{}")).toMatchObject({
        status: 200,
        message: "The service answered HTTP 200 with an HTML page (text/html) instead of JSON.",
      });
    } finally {
      await client.close();
      await mcpProjectFilesClientServer.close();
    }
  });
});

describe("sandbox project-files move_files after a workspace mirror conflict", () => {
  const fileId = "33333333-3333-4333-8333-333333333333";
  const fromParentFolderId = "44444444-4444-4444-8444-444444444444";

  async function moveWithConflictedMirror(revertBody: unknown) {
    // Both paths exist, so the mirror refuses (`destination_exists`) and the client moves the file back.
    await writeFile(join(taskRoot, "docs/logo.png"), "moving");
    await mkdir(join(taskRoot, "docs/brand"), { recursive: true });
    await writeFile(join(taskRoot, "docs/brand/logo.png"), "already there");
    const requests = installBrokerResponses([
      {
        moved: [fileId],
        movedPaths: [{ fileId, fromPath: "docs/logo.png", toPath: "docs/brand/logo.png", fromParentFolderId }],
        skipped: [],
      },
      revertBody,
    ]);
    const client = new Client({ name: "project-files-move-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await mcpProjectFilesClientServer.connect(serverTransport);
      await client.connect(clientTransport);
      const result = (await client.callTool({
        name: PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFiles,
        arguments: { file_ids: [fileId], destination_folder_id: randomUUID() },
      })) as { isError?: boolean; content: Array<{ text: string }> };
      return { result, body: JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>, requests };
    } finally {
      await client.close();
      await mcpProjectFilesClientServer.close();
    }
  }

  test("a move back that skipped the file for a taken name is not reported as reverted", async () => {
    const { result, body, requests } = await moveWithConflictedMirror({
      moved: [],
      movedPaths: [],
      skipped: [{ fileId, reason: MOVE_FILES_NAME_TAKEN_REASON, message: "A file named ..." }],
    });

    expect(requests[1]).toMatchObject({ file_ids: [fileId], destination_folder_id: fromParentFolderId });
    expect(result.isError).toBe(true);
    expect(body).toMatchObject({
      error: "workspace_mirror_conflict",
      message:
        "the workspace paths could not be mirrored and the move could not be undone, so the project files and the workspace disagree for the listed paths",
      reverted: false,
      notRevertedBecause: ["A file named ..."],
    });
  });

  test("a move back that moved the file is reported as reverted", async () => {
    const { body } = await moveWithConflictedMirror({ moved: [fileId], movedPaths: [], skipped: [] });

    expect(body).toMatchObject({
      error: "workspace_mirror_conflict",
      message:
        "the workspace paths could not be mirrored, so the conflicting move was reverted; resolve the listed paths first",
      reverted: true,
    });
    expect(body).not.toHaveProperty("notRevertedBecause");
  });
});

function installBrokerResponses(
  bodies: unknown[],
  statuses: number[] = bodies.map(() => 200),
): Array<Record<string, unknown>> {
  const requests: Array<Record<string, unknown>> = [];
  let index = 0;
  globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const status = statuses[index] ?? 200;
    const body = bodies[index];
    index += 1;
    return Response.json(body, { status });
  }) as unknown as typeof fetch;
  return requests;
}
