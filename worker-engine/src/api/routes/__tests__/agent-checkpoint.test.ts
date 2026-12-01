import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "@/agent/checkpoints.ts";
import type { AgentSession, AgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import type { ProjectDriveAccess } from "@/sandbox/project-drive-access.ts";
import { createAgentCheckpointHandler } from "../agent-checkpoint.ts";

afterEach(() => configureDriveWriteThrough(null));

describe("agent checkpoint route", () => {
  test("a project on its Drive refuses checkpoint create and restore instead of restoring the stale host copy", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-drive-"));
    try {
      const projectId = randomUUID();
      const cwd = join(root, "projects", projectId);
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "index.html"), "<h1>stale host copy</h1>", "utf-8");
      const session = makeSession(cwd);
      const pool = new FakeRouteCheckpointPool(session, projectId);
      let synced = 0;
      const handler = createAgentCheckpointHandler(pool as unknown as PgPool, new FakeStore(session), {
        artifactsRoot: root,
        syncWorkspace: async () => {
          synced += 1;
          throw new Error("restore must not write Files from the host copy");
        },
      });
      // Turn checkpoints are written by the agent loop, which does not go through
      // this route, so a project in this state does have checkpoints to restore.
      const { id: checkpointId } = await createCheckpoint(pool as unknown as PgPool, {
        taskId: session.task_id,
        sessionId: session.id,
        cwdPath: cwd,
        triggeredBy: "agent",
        note: "Agent turn",
        artifactsRoot: root,
      });
      configureDriveWriteThrough({
        access: {} as ProjectDriveAccess,
        isProjectOnDrive: async (id) => id === projectId,
        holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
        refreshMirror: async () => undefined,
        proxyOrigin: "https://worker.somic.test",
      });

      const restore = handler.restore(
        new Request("http://test", { method: "POST" }),
        session.id,
        checkpointId,
        authCtx(),
      );
      await expect(restore).rejects.toMatchObject({ code: "CHECKPOINT_UNAVAILABLE_ON_PROJECT_DRIVE", statusCode: 409 });
      const create = handler.create(new Request("http://test", { method: "POST", body: "{}" }), session.id, authCtx());
      await expect(create).rejects.toMatchObject({ code: "CHECKPOINT_UNAVAILABLE_ON_PROJECT_DRIVE", statusCode: 409 });
      expect(synced).toBe(0);
      expect(pool.checkpoints).toHaveLength(1);
      expect(session.status).toBe("idle");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("restore returns the pre-restore safety checkpoint id", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-route-"));
    try {
      const cwd = join(root, "cwd");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "index.html"), "<h1>snapshot</h1>", "utf-8");
      const session = makeSession(cwd);
      const pool = new FakeRouteCheckpointPool(session);
      const syncCalls: Array<{ taskId: string; sessionId: string; checkpointId: string | null; sourceKind: string }> =
        [];
      const handler = createAgentCheckpointHandler(pool as unknown as PgPool, new FakeStore(session), {
        artifactsRoot: root,
        syncWorkspace: async (_pool, input) => {
          syncCalls.push({
            taskId: input.taskId,
            sessionId: input.sessionId ?? "",
            checkpointId: input.checkpointId ?? null,
            sourceKind: input.sourceKind,
          });
          return {
            projectId: null,
            synced: 1,
            syncedPaths: [],
            confirmedPaths: [],
            deletedPaths: [],
            deletedFolderPaths: [],
            createdFolderPaths: [],
            skipped: {},
          };
        },
      });

      const createRes = await handler.create(
        new Request("http://test", { method: "POST", body: JSON.stringify({ note: "manual" }) }),
        session.id,
        authCtx(),
      );
      const created = (await createRes.json()) as { checkpointId: string };
      await writeFile(join(cwd, "index.html"), "<h1>mutated</h1>", "utf-8");

      const restoreRes = await handler.restore(
        new Request("http://test", { method: "POST" }),
        session.id,
        created.checkpointId,
        authCtx(),
      );
      const restored = (await restoreRes.json()) as {
        checkpointId: string;
        restoredFromId: string;
        filesSynced: number;
      };

      expect(restored.restoredFromId).toBe(created.checkpointId);
      expect(restored.checkpointId).not.toBe(created.checkpointId);
      expect(restored.filesSynced).toBe(1);
      expect(pool.checkpoints.map((row) => row.note)).toContain("pre-restore safety snapshot");
      expect(syncCalls).toEqual([
        {
          taskId: session.task_id,
          sessionId: session.id,
          checkpointId: pool.checkpoints.at(-1)?.id ?? null,
          sourceKind: "checkpoint_restore",
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a shared project workspace off its Drive refuses create and restore instead of wiping the sibling chats' files", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-shared-project-"));
    try {
      const projectId = randomUUID();
      // Project mode: the session's cwd IS the project's canonical root, the one
      // tree every chat in the project works in.
      const cwd = join(root, "projects", projectId);
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "index.html"), "<h1>chat A</h1>", "utf-8");
      const session = makeSession(cwd);
      const pool = new FakeRouteCheckpointPool(session, projectId);
      let synced = 0;
      const handler = createAgentCheckpointHandler(pool as unknown as PgPool, new FakeStore(session), {
        artifactsRoot: root,
        syncWorkspace: async () => {
          synced += 1;
          throw new Error("a refused restore must not sync Files");
        },
      });
      // Turn checkpoints are written by the agent loop, which does not go through
      // this route, so a project in this state does have checkpoints to restore.
      const checkpoint = await createCheckpoint(pool as unknown as PgPool, {
        taskId: session.task_id,
        sessionId: session.id,
        cwdPath: cwd,
        triggeredBy: "agent",
        note: "Agent turn",
        artifactsRoot: root,
      });
      // A sibling chat writes into the shared tree after that snapshot was taken.
      await writeFile(join(cwd, "chat-b.md"), "sibling work", "utf-8");

      // No Drive write-through is configured: this project's turns run on its own
      // DigitalOcean server or on the worker host. That is the whole set the
      // Drive-only guard used to wave through.
      const restore = handler.restore(
        new Request("http://test", { method: "POST" }),
        session.id,
        checkpoint.id,
        authCtx(),
      );
      await expect(restore).rejects.toMatchObject({
        code: "CHECKPOINT_UNAVAILABLE_ON_SHARED_PROJECT",
        statusCode: 409,
      });
      const create = handler.create(new Request("http://test", { method: "POST", body: "{}" }), session.id, authCtx());
      await expect(create).rejects.toMatchObject({
        code: "CHECKPOINT_UNAVAILABLE_ON_SHARED_PROJECT",
        statusCode: 409,
      });

      // The sibling's file survives, the full-sweep sync that would tombstone it
      // in Files never runs, and no safety snapshot was taken on the way.
      await expect(readFile(join(cwd, "chat-b.md"), "utf-8")).resolves.toBe("sibling work");
      expect(synced).toBe(0);
      expect(pool.checkpoints).toHaveLength(1);
      expect(session.status).toBe("idle");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function authCtx(): AuthContext {
  return {
    userId: "user-1",
    email: "user@example.test",
    name: "User",
    userRole: "user",
    sessionToken: "token",
    teamId: "team-1",
    teamName: "Team",
    teamRole: "member",
  };
}

function makeSession(cwdPath: string): AgentSession {
  return {
    id: randomUUID(),
    task_id: randomUUID(),
    provider: "claude",
    provider_session_id: null,
    provider_options: {},
    cwd_path: cwdPath,
    status: "idle",
    created_at: new Date(),
    updated_at: new Date(),
    last_message_at: null,
    failure_count: 0,
    turn_count: 0,
    codex_usage_cumulative: null,
  };
}

class FakeStore implements AgentSessionStore {
  constructor(private readonly session: AgentSession) {}
  async getOrCreate(): Promise<AgentSession> {
    return this.session;
  }
  async getById(id: string): Promise<AgentSession | null> {
    return id === this.session.id ? this.session : null;
  }
  async getByTask(): Promise<AgentSession | null> {
    return this.session;
  }
  async setStatus(): Promise<void> {}
  async updateProviderSessionId(): Promise<void> {}
  async updateRuntimeCapabilityPromptDigest(): Promise<void> {}
  async updateCodexUsageCumulative(): Promise<void> {}
  async appendMessage(): Promise<void> {}
  async updateLifecycleTiming(): Promise<boolean> {
    return false;
  }
  async loadMessages(): Promise<[]> {
    return [];
  }
  async latestSeq(): Promise<number> {
    return 0;
  }
  async recordTurnOutcome(): Promise<{ failureCount: number; turnCount: number }> {
    return { failureCount: 0, turnCount: 0 };
  }
}

interface CheckpointRow {
  id: string;
  task_id: string;
  session_id: string | null;
  parent_checkpoint_id: string | null;
  cwd_snapshot_path: string;
  preview_path: string | null;
  triggered_by: "user" | "agent" | "imported";
  note: string | null;
  created_at: Date;
}

class FakeRouteCheckpointPool {
  checkpoints: CheckpointRow[] = [];

  constructor(
    private readonly session: AgentSession,
    private readonly projectId: string | null = null,
  ) {}

  async query<T>(sql: string, params: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    // The acting user owns the project, so the route's edit check rests on a project role.
    if (sql.includes("SELECT id, team_id, status, visibility, default_access, created_by")) {
      return rows([
        {
          id: this.projectId,
          team_id: "team-1",
          status: "active",
          visibility: "team",
          default_access: "edit",
          created_by: "user-1",
        },
      ] as T[]);
    }
    if (sql.includes("SELECT project_id FROM tasks")) {
      return rows([{ project_id: this.projectId }] as T[]);
    }
    // The session owner lookup also selects `t.project_id`, so it must be
    // matched before the restore loader branch below.
    if (sql.includes("t.created_by") && sql.includes("JOIN tasks")) {
      return rows([{ created_by: "user-1", team_id: "team-1", project_id: this.projectId }] as T[]);
    }
    // The restore loader joins tasks for the session's project, so it must be
    // matched before the generic owner lookup that also mentions `JOIN tasks`.
    if (sql.includes("t.project_id") && sql.includes("FROM agent_sessions s")) {
      if (params[0] !== this.session.id) return rows([]);
      return rows([{ ...this.session, project_id: this.projectId }] as T[]);
    }
    if (sql.includes("JOIN tasks")) {
      return rows([{ created_by: "user-1", team_id: "team-1" }] as T[]);
    }
    if (sql.includes("UPDATE agent_sessions") && sql.includes("SET status = 'running'")) {
      const [id, expectedStatus] = params as [string, AgentSession["status"]];
      if (id === this.session.id && this.session.status === expectedStatus) {
        this.session.status = "running";
        return rows([{ id }] as T[]);
      }
      return rows([]);
    }
    if (sql.includes("UPDATE agent_sessions") && sql.includes("SET status = $2")) {
      const [id, status] = params as [string, AgentSession["status"]];
      if (id === this.session.id && this.session.status === "running") {
        this.session.status = status;
      }
      return rows([]);
    }
    if (sql.includes("FROM agent_sessions")) {
      return rows((params[0] === this.session.id ? [this.session] : []) as T[]);
    }
    if (sql.includes("FROM checkpoints") && sql.includes("WHERE id = $1")) {
      return rows(this.checkpoints.filter((row) => row.id === params[0]) as T[]);
    }
    if (sql.includes("SELECT id FROM checkpoints WHERE task_id = $1")) {
      const latest = this.checkpoints.filter((row) => row.task_id === params[0]).at(-1);
      return rows((latest ? [{ id: latest.id }] : []) as T[]);
    }
    if (sql.includes("INSERT INTO checkpoints")) {
      const inserted: CheckpointRow = {
        id: params[0] as string,
        task_id: params[1] as string,
        session_id: (params[2] as string | null) ?? null,
        parent_checkpoint_id: (params[3] as string | null) ?? null,
        cwd_snapshot_path: params[4] as string,
        preview_path: (params[5] as string | null) ?? null,
        triggered_by: params[6] as CheckpointRow["triggered_by"],
        note: (params[7] as string | null) ?? null,
        created_at: new Date(1_700_000_000_000 + this.checkpoints.length),
      };
      this.checkpoints.push(inserted);
      return rows([inserted] as T[]);
    }
    if (sql.includes("FROM checkpoints") && sql.includes("WHERE session_id = $1")) {
      return rows(this.checkpoints.filter((row) => row.session_id === params[0]) as T[]);
    }
    return rows([]);
  }
}

function rows<T>(rowsValue: T[]): { rows: T[]; rowCount: number } {
  return { rows: rowsValue, rowCount: rowsValue.length };
}
