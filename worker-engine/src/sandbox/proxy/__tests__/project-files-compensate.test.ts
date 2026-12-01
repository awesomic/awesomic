/**
 * The broker's `commit_delete_file` dual-write is ordered filesystem-first:
 * `deps.mutateWorkspace` removes the workspace bytes and only THEN does the DB
 * transaction tombstone the row. Every failure between those two points is a
 * window where the bytes are gone but the file still reads as present in the
 * Files panel — silent user data loss. `execution.compensate()` is the only
 * thing that closes that window, and `execution.finalize()` is the only thing
 * that releases the host-side handle either way.
 *
 * These cases drive the real proxy entry point (`handleProjectFilesProxy`)
 * against real Postgres on a project whose rollout state is `enabled`, so the
 * commit that fails is the actual production commit, not a stub. Requests carry
 * a genuinely signed `sbx_` sandbox token, which is the only transport that
 * reaches this path in production: `hostProjectFileWorkspaceMutator` fails
 * closed for a persistent `rt_` runtime. What is injected is only the host
 * boundary the proxy already declares as a dependency — the workspace mutator,
 * durable storage, and the rate limiter.
 *
 * Two commit failures are exercised on purpose, because they exit through
 * different arms of the outer error mapper: an infrastructure failure (the pool
 * refuses a connection, mapped to 500) and an authorization failure (a receipt
 * that does not resolve, mapped to 409/403 by `WorkerError`). A compensation
 * that only ran for one of them would still lose files for the other.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import {
  authorizePreparedProjectFileMutation,
  type HostProjectFileWorkspaceMutationExecution,
  type ProjectFileFingerprint,
  type ProjectFileMutationAuthorization,
  prepareProjectFileDeleteForAgent,
} from "@/project-files/agent-project-file-organize.ts";
import type { ProjectFileSyncScope } from "@/project-files/agent-project-file-sync.ts";
import { PROJECT_FILE_INTERNAL_ACTION_NAMES } from "@/project-files/agent-project-file-sync-contract.ts";
import { RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION } from "@/runtime/runtime-wire.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  handleProjectFilesProxy,
  type ProjectFilesProxyDeps,
  type ProjectFileWorkspaceMutator,
} from "../project-files.ts";
import { issueSandboxToken } from "../tokens.ts";

const DB_AVAILABLE = await isDbReachable();

const FENCE_MESSAGE = "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED";
const SANDBOX_NAME = "awesomic-compensation-test";

describe.skipIf(!DB_AVAILABLE)("broker delete compensation at the project-files proxy (real postgres)", () => {
  let pool: PgPool;
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  /** The user message that started the turn; the broker acts as its author. */
  const turnId = randomUUID();

  /** The host workspace as the proxy's mutator sees it: path -> bytes. */
  const workspaceFiles = new Map<string, Buffer>();
  /** Durable object storage as `deps.storage` sees it: storage_path -> bytes. */
  const durableObjects = new Map<string, Buffer>();

  interface SeededFile {
    fingerprint: ProjectFileFingerprint;
    workspacePath: string;
    storagePath: string;
    bytes: Buffer;
  }
  const files = new Map<string, SeededFile>();

  let scope: ProjectFileSyncScope;

  // ---------------------------------------------------------------- seeding

  async function seedWorkspaceFile(label: string): Promise<SeededFile> {
    const fileId = randomUUID();
    const name = `${label}.html`;
    const workspacePath = `slides/${name}`;
    const storagePath = `projects/${projectId}/${name}`;
    const bytes = Buffer.from(`<h1>${label}</h1>`, "utf-8");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const versionId = randomUUID();

    await pool.query(
      `INSERT INTO project_files
         (id, project_id, name, kind, mime_type, uploaded_by, upload_status, storage_path, size_bytes, metadata)
       VALUES ($1, $2, $3, 'file', 'text/html', $4, 'active', $5, $6, $7::jsonb)`,
      [
        fileId,
        projectId,
        name,
        userId,
        storagePath,
        bytes.byteLength,
        JSON.stringify({
          source_kind: "agent_write",
          task_id: taskId,
          session_id: sessionId,
          source_path: workspacePath,
        }),
      ],
    );
    await pool.query(
      `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256)
       VALUES ($1, $2, 1, $3, $4, $5)`,
      [versionId, fileId, storagePath, bytes.byteLength, sha256],
    );
    await pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [fileId, versionId]);

    workspaceFiles.set(workspacePath, Buffer.from(bytes));
    durableObjects.set(storagePath, Buffer.from(bytes));

    const seeded: SeededFile = {
      fingerprint: { fileId, name, sizeBytes: bytes.byteLength, sha256, currentVersion: 1 },
      workspacePath,
      storagePath,
      bytes,
    };
    files.set(label, seeded);
    return seeded;
  }

  function seeded(label: string): SeededFile {
    const value = files.get(label);
    if (!value) throw new Error(`test file ${label} was not seeded`);
    return value;
  }

  async function deletedAtOf(fileId: string): Promise<string | null> {
    const row = await pool.query<{ deleted_at: string | null }>(
      `SELECT deleted_at::text FROM project_files WHERE id = $1`,
      [fileId],
    );
    return row.rows[0]?.deleted_at ?? null;
  }

  // ------------------------------------------------------- injected host deps

  interface MutatorSpy {
    /** Ordered lifecycle log, so "compensate then finalize" is provable. */
    calls: string[];
    /** Bytes the proxy handed the host mutator, i.e. what compensation can restore. */
    contentSeen: Buffer[];
  }

  function newSpy(): MutatorSpy {
    return { calls: [], contentSeen: [] };
  }

  const COMPENSATION_FAILURE = new Error("host workspace write-back failed");

  /**
   * Stands in for the real host mutator: it deletes the workspace bytes up
   * front (exactly the irreversible half of the dual-write) and hands back an
   * execution whose `compensate` writes them back from the content the proxy
   * read out of durable storage.
   */
  function workspaceMutator(
    spy: MutatorSpy,
    opts: { compensateThrows?: boolean; finalizeThrows?: boolean } = {},
  ): ProjectFileWorkspaceMutator {
    return async (input) => {
      spy.calls.push("mutate");
      spy.contentSeen.push(Buffer.from(input.content));
      const path = input.target.workspacePath;
      if (!path) throw new Error("workspace mutator invoked without a workspace path");
      workspaceFiles.delete(path);
      const execution: HostProjectFileWorkspaceMutationExecution = {
        filesystemProof: {
          kind: "workspace_deleted",
          workspacePath: path,
          sizeBytes: input.target.sizeBytes ?? 0,
          sha256: input.target.sha256 ?? "",
          afterState: "absent",
          attestedBy: "host",
        },
        async compensate() {
          spy.calls.push("compensate");
          if (opts.compensateThrows) throw COMPENSATION_FAILURE;
          workspaceFiles.set(path, Buffer.from(input.content));
        },
        async finalize() {
          spy.calls.push("finalize");
          if (opts.finalizeThrows) throw new Error("host handle cleanup failed");
        },
      };
      return execution;
    };
  }

  const storage = {
    kind: "local",
    async getStream(key: string) {
      const bytes = durableObjects.get(key);
      if (!bytes) throw new Error(`no durable object at ${key}`);
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(bytes));
          controller.close();
        },
      });
    },
  } as unknown as StorageDriver;

  function buildDeps(spy: MutatorSpy, overrides: Partial<ProjectFilesProxyDeps> = {}): ProjectFilesProxyDeps {
    return {
      pool,
      storage,
      rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) },
      mutateWorkspace: workspaceMutator(spy),
      ...overrides,
    };
  }

  /** A pool that answers reads but refuses the commit transaction's connection. */
  function poolThatRefusesTransactions(): PgPool {
    return new Proxy(pool, {
      get(target, property, receiver) {
        if (property === "connect") {
          return async () => {
            throw new Error("remaining connection slots are reserved");
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as PgPool;
  }

  function commitDeleteRequest(
    file: SeededFile,
    authorization: ProjectFileMutationAuthorization,
    token = mutationToken(),
  ): Request {
    return new Request("https://worker.local/proxy/project-files", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        action: PROJECT_FILE_INTERNAL_ACTION_NAMES.commitDeleteFile,
        file_id: file.fingerprint.fileId,
        name: file.fingerprint.name,
        size_bytes: file.fingerprint.sizeBytes,
        sha256: file.fingerprint.sha256,
        current_version: file.fingerprint.currentVersion,
        operation_id: authorization.operationId,
        receipt: authorization.receipt,
      }),
    });
  }

  /** A genuinely signed sandbox token scoped to this session and the mutation audience. */
  function mutationToken(): string {
    return issueSandboxToken(SANDBOX_NAME, sessionId, RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION, turnId);
  }

  /** Real prepare + real one-shot authorization, exactly as the sandbox obtains them. */
  async function realAuthorization(file: SeededFile): Promise<ProjectFileMutationAuthorization> {
    const prepared = await prepareProjectFileDeleteForAgent(pool, scope, file.fingerprint);
    expect(prepared.workspacePath).toBe(file.workspacePath);
    return authorizePreparedProjectFileMutation(pool, scope, "delete", prepared);
  }

  // -------------------------------------------------------------- lifecycle

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'broker-compensation', $2)`, [
      teamId,
      `broker-compensation-${teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'broker-compensation', $3)`,
      [userId, `broker-compensation-${userId}@test.local`, teamId],
    );
    // The chat's creator is a member of its team, as every real chat creator is.
    await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'owner')`, [teamId, userId]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Broker Compensation', $3, 'private', 'edit', $4, TRUE)`,
      [projectId, teamId, `broker-compensation-${projectId}`, userId],
    );
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'Deck', $2, $3, $4)`, [
      taskId,
      teamId,
      userId,
      projectId,
    ]);
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path) VALUES ($1, $2, 'cursor', 'running', $3)`,
      [sessionId, taskId, `/tmp/${projectId}`],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       VALUES ($1, $2, 1, 'user', 'message', $3::jsonb)`,
      [turnId, sessionId, JSON.stringify({ type: "message", role: "user", text: "Delete it", author: { id: userId } })],
    );

    // Seed every fixture while the project is still unfenced: migration 196
    // blocks INSERT into project_files too, so nothing can be added afterwards.
    const labels = [
      "happy",
      "pool-failure",
      "authorization-failure",
      "compensation-failure",
      "finalize-failure",
      "unscoped-token",
    ];
    for (const label of labels) {
      await seedWorkspaceFile(label);
    }

    await pool.query(
      `INSERT INTO project_workspace_rollout_state (project_id, operation_id, state, origin)
       VALUES ($1, $2, 'enabled', 'migrated_project')`,
      [projectId, randomUUID()],
    );

    scope = {
      sessionId,
      taskId,
      teamId,
      projectId,
      actorUserId: userId,
      actorUserRole: "user",
      actorTeamRole: "member",
    };
  });

  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    // The fence blocks the cascade into project_files, so the rollout row goes first.
    await pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  });

  // ------------------------------------------------------------------ cases

  test("the fixture project is really fenced, so the commit path under test is the guarded one", async () => {
    // Without this the happy-path case could be passing on an unfenced project
    // and would prove nothing about the shipped admission.
    await expect(
      pool.query(`UPDATE project_files SET deleted_at = NOW() WHERE id = $1`, [seeded("happy").fingerprint.fileId]),
    ).rejects.toThrow(FENCE_MESSAGE);
  });

  test("the happy path commits the delete and never compensates", async () => {
    const file = seeded("happy");
    const spy = newSpy();
    const authorization = await realAuthorization(file);

    const response = await handleProjectFilesProxy(commitDeleteRequest(file, authorization), buildDeps(spy));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ fileId: file.fingerprint.fileId, workspacePath: file.workspacePath });
    // No compensation, and the cleanup handle is still released.
    expect(spy.calls).toEqual(["mutate", "finalize"]);
    // The bytes stay deleted, and the row is tombstoned: both halves landed.
    expect(workspaceFiles.has(file.workspacePath)).toBe(false);
    expect(await deletedAtOf(file.fingerprint.fileId)).not.toBeNull();
    // Proof identity: the committer only accepts `execution.filesystemProof`.
    // A synthesized proof would have failed authorization above with 403.
    expect(spy.contentSeen[0]?.equals(file.bytes)).toBe(true);
  });

  test("a token without the mutation audience is rejected before any workspace byte is touched", async () => {
    const file = seeded("unscoped-token");
    const spy = newSpy();
    // A read-scoped broker token: valid signature, valid session, wrong audience.
    const readOnlyToken = issueSandboxToken(SANDBOX_NAME, sessionId);

    const response = await handleProjectFilesProxy(
      commitDeleteRequest(file, { operationId: randomUUID(), receipt: "x".repeat(43) }, readOnlyToken),
      buildDeps(spy),
    );

    expect(response.status).toBe(401);
    // The irreversible half never ran, so there is nothing to compensate. This
    // is the ordering that makes compensation a last resort rather than routine.
    expect(spy.calls).toEqual([]);
    expect(workspaceFiles.get(file.workspacePath)?.equals(file.bytes)).toBe(true);
  });

  test("an infrastructure commit failure restores the workspace bytes and still finalizes", async () => {
    const file = seeded("pool-failure");
    const spy = newSpy();
    const authorization = await realAuthorization(file);

    const response = await handleProjectFilesProxy(
      commitDeleteRequest(file, authorization),
      buildDeps(spy, { pool: poolThatRefusesTransactions() }),
    );

    expect(response.status).toBe(500);
    // compensate ran, and ran before finalize; finalize ran despite the throw.
    expect(spy.calls).toEqual(["mutate", "compensate", "finalize"]);
    // The user's file is byte-for-byte back where it was.
    expect(workspaceFiles.get(file.workspacePath)?.equals(file.bytes)).toBe(true);
    // And the durable row was never tombstoned, so the panel and disk agree.
    expect(await deletedAtOf(file.fingerprint.fileId)).toBeNull();
  });

  test("an authorization commit failure compensates too, and the original conflict is surfaced unchanged", async () => {
    const file = seeded("authorization-failure");
    const spy = newSpy();
    // A receipt that does not resolve: an expired, replayed, or forged one-shot
    // authorization. This fails inside the commit transaction, after the host
    // mutator has already removed the bytes.
    const authorization: ProjectFileMutationAuthorization = {
      operationId: randomUUID(),
      receipt: "z".repeat(43),
    };

    const response = await handleProjectFilesProxy(commitDeleteRequest(file, authorization), buildDeps(spy));

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "PROJECT_FILE_MUTATION_AUTHORIZATION_INVALID" });
    expect(spy.calls).toEqual(["mutate", "compensate", "finalize"]);
    expect(workspaceFiles.get(file.workspacePath)?.equals(file.bytes)).toBe(true);
    expect(await deletedAtOf(file.fingerprint.fileId)).toBeNull();
  });

  test("a compensation failure surfaces an AggregateError carrying BOTH errors, and is never swallowed", async () => {
    const file = seeded("compensation-failure");
    const spy = newSpy();
    const authorization: ProjectFileMutationAuthorization = {
      operationId: randomUUID(),
      receipt: "y".repeat(43),
    };

    // The proxy builds the AggregateError with the global constructor and its
    // own outer handler then flattens it into an HTTP body, so the constituent
    // errors are only observable at construction time. Capture them there.
    // Both traps are needed: JSC reaches a patched global error constructor
    // through [[Call]], not [[Construct]].
    const NativeAggregateError = globalThis.AggregateError;
    const captured: AggregateError[] = [];
    const capture = (args: unknown[]): AggregateError => {
      const instance = Reflect.construct(NativeAggregateError, args) as AggregateError;
      captured.push(instance);
      return instance;
    };
    globalThis.AggregateError = new Proxy(NativeAggregateError, {
      apply: (_target, _thisArg, args: unknown[]) => capture(args),
      construct: (_target, args: unknown[]) => capture(args),
    });

    let response: Response;
    try {
      response = await handleProjectFilesProxy(
        commitDeleteRequest(file, authorization),
        buildDeps(spy, { mutateWorkspace: workspaceMutator(spy, { compensateThrows: true }) }),
      );
    } finally {
      globalThis.AggregateError = NativeAggregateError;
    }

    expect(captured).toHaveLength(1);
    const aggregate = captured[0] as AggregateError;
    expect(aggregate.errors).toHaveLength(2);
    // Both halves, by identity: the commit error that started it and the
    // compensation error that made it unrecoverable.
    expect(aggregate.errors[1]).toBe(COMPENSATION_FAILURE);
    expect((aggregate.errors[0] as Error).name).toBe("ProjectFileMutationAuthorizationError");
    expect(aggregate.message).toContain("compensation failed");

    // Observable contract: this is NOT reported as the plain 403 the previous
    // case produced. If compensation failure were swallowed, the caller would
    // see an ordinary recoverable conflict for an unrecoverable byte loss.
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: "project-file delete commit and compensation failed" });

    // `finalize` is in a `finally`, so it runs even when the catch arm throws.
    expect(spy.calls).toEqual(["mutate", "compensate", "finalize"]);
    // Honest state check: the bytes really are gone. That is the point of the
    // AggregateError — the loss must be loud, not quietly reported as a conflict.
    expect(workspaceFiles.has(file.workspacePath)).toBe(false);
    expect(await deletedAtOf(file.fingerprint.fileId)).toBeNull();
  });

  test("a finalize failure does not turn a committed delete into a reported failure", async () => {
    const file = seeded("finalize-failure");
    const spy = newSpy();
    const authorization = await realAuthorization(file);

    const response = await handleProjectFilesProxy(
      commitDeleteRequest(file, authorization),
      buildDeps(spy, { mutateWorkspace: workspaceMutator(spy, { finalizeThrows: true }) }),
    );

    // Cleanup is best-effort: the delete already happened on both sides, so a
    // handle-release failure must not be reported as a failed delete.
    expect(response.status).toBe(200);
    expect(spy.calls).toEqual(["mutate", "finalize"]);
    expect(await deletedAtOf(file.fingerprint.fileId)).not.toBeNull();
  });
});
