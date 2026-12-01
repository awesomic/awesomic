/**
 * Route tests for §34 PR-S1 guest comments on a public preview.
 *
 * DB-gated (real Postgres): exercises the public-visibility gate, anonymous
 * create with name + guest_id, and the own-comments-only list filter. Mock-pool
 * tests would not run the SQL, so these run against worker_engine_test.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { PgPool } from "@/db/pool.ts";
import { getTestPool, isDbReachable } from "../../../__tests__/setup.ts";
import { createAgentCwdHandler } from "../agent-cwd.ts";
import { createGuestCommentsHandler } from "../guest-comments.ts";

const DB_AVAILABLE = await isDbReachable();

function guestCtx(): AuthContext {
  return {
    userId: "",
    email: "",
    name: "",
    avatarUrl: null,
    userRole: "user",
    sessionToken: "",
    teamId: null,
    teamName: null,
    teamRole: null,
  };
}

function req(path: string, method = "GET", body?: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe.skipIf(!DB_AVAILABLE)("createGuestCommentsHandler", () => {
  let pool: PgPool;
  let call: (request: Request) => Promise<Response>;
  let teamId: string;
  let userId: string;
  let taskId: string;
  let publicSessionId: string;
  let privateSessionId: string;
  let cwdRoot: string;

  beforeAll(async () => {
    pool = await getTestPool();
    const store = createAgentSessionStore(pool);
    const cwd = createAgentCwdHandler(pool, store);
    const handler = createGuestCommentsHandler(pool, cwd);
    // Mirror production: withOptionalAuth supplies the (anonymous) ctx and
    // withErrorHandler turns thrown Validation/Forbidden errors into 4xx.
    call = withErrorHandler((request: Request) => handler.handle(request, guestCtx()));

    teamId = randomUUID();
    userId = randomUUID();
    taskId = randomUUID();
    publicSessionId = randomUUID();
    privateSessionId = randomUUID();
    cwdRoot = await mkdtemp(join(tmpdir(), "somic-guest-comments-"));

    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'guest-comments', $2)`, [
      teamId,
      `guest-comments-${teamId}`,
    ]);
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'owner', $3)`, [
      userId,
      `guest-comments-${userId}@test.local`,
      teamId,
    ]);
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, agent_provider) VALUES ($1, 'guest comments', $2, $3, 'claude')`,
      [taskId, teamId, userId],
    );
    await pool.query(`INSERT INTO agent_sessions (id, task_id, cwd_path) VALUES ($1, $2, $3)`, [
      publicSessionId,
      taskId,
      cwdRoot,
    ]);
    await pool.query(`INSERT INTO agent_sessions (id, task_id, cwd_path, status) VALUES ($1, $2, $3, 'archived')`, [
      privateSessionId,
      taskId,
      cwdRoot,
    ]);
    // index.html is shared publicly on the public session; the private session
    // has no share row (defaults to team visibility).
    await pool.query(
      `INSERT INTO agent_session_file_shares (session_id, path, visibility, created_by)
       VALUES ($1, 'index.html', 'public', $2)`,
      [publicSessionId, userId],
    );
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    await rm(cwdRoot, { recursive: true, force: true });
  });

  test("an anonymous guest can create a comment on a public file", async () => {
    const res = await call(
      req(`/agent/sessions/${publicSessionId}/guest-comments`, "POST", {
        file: "index.html",
        text: "the hero copy is too long",
        name: "Sam Guest",
        guest_id: "guest-aaa",
        x: 12,
        y: 34,
      }),
    );
    expect(res.status).toBe(201);
    const row = (await res.json()) as Record<string, unknown>;
    expect(row.text).toBe("the hero copy is too long");
    expect(row.author).toBe("Sam Guest");
    expect(row.author_id).toBeNull();
    expect(row.guest_id).toBe("guest-aaa");
    expect(row.target_path).toBe("index.html");
  });

  test("rejects an anonymous comment when the file is not shared publicly", async () => {
    // An anonymous caller fails the read gate first (401), so the file's
    // existence/visibility is never leaked. (An authenticated teammate who can
    // read a team file but it isn't public is rejected with 403 by the explicit
    // visibility check.)
    const res = await call(
      req(`/agent/sessions/${privateSessionId}/guest-comments`, "POST", {
        file: "index.html",
        text: "should be blocked",
        name: "Sam Guest",
        guest_id: "guest-aaa",
      }),
    );
    expect(res.status).toBe(401);
  });

  test("requires a name and a guest_id", async () => {
    const noName = await call(
      req(`/agent/sessions/${publicSessionId}/guest-comments`, "POST", {
        file: "index.html",
        text: "no name",
        guest_id: "guest-aaa",
      }),
    );
    expect(noName.status).toBe(400);

    const noGuestId = await call(
      req(`/agent/sessions/${publicSessionId}/guest-comments`, "POST", {
        file: "index.html",
        text: "no guest id",
        name: "Sam Guest",
      }),
    );
    expect(noGuestId.status).toBe(400);
  });

  test("list returns only the requesting guest's own comments", async () => {
    // A different guest leaves a comment on the same public file.
    await call(
      req(`/agent/sessions/${publicSessionId}/guest-comments`, "POST", {
        file: "index.html",
        text: "another guest's note",
        name: "Other Guest",
        guest_id: "guest-bbb",
      }),
    );

    const res = await call(req(`/agent/sessions/${publicSessionId}/guest-comments?file=index.html&guest_id=guest-aaa`));
    expect(res.status).toBe(200);
    const rows = (await res.json()) as Array<{ guest_id: string }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.guest_id === "guest-aaa")).toBe(true);
  });

  test("list requires file and guest_id query params", async () => {
    const res = await call(req(`/agent/sessions/${publicSessionId}/guest-comments?file=index.html`));
    expect(res.status).toBe(400);
  });

  async function createForEdit(guestId: string): Promise<string> {
    const res = await call(
      req(`/agent/sessions/${publicSessionId}/guest-comments`, "POST", {
        file: "index.html",
        text: "original text",
        name: "Editor Guest",
        guest_id: guestId,
      }),
    );
    return ((await res.json()) as { id: string }).id;
  }

  test("a guest can edit their own comment", async () => {
    const id = await createForEdit("guest-edit");
    const res = await call(
      req(`/agent/sessions/${publicSessionId}/guest-comments/${id}`, "PATCH", {
        guest_id: "guest-edit",
        text: "edited text",
      }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { text: string }).text).toBe("edited text");
  });

  test("a guest cannot edit another guest's comment", async () => {
    const id = await createForEdit("guest-owner");
    const res = await call(
      req(`/agent/sessions/${publicSessionId}/guest-comments/${id}`, "PATCH", {
        guest_id: "guest-intruder",
        text: "hijacked",
      }),
    );
    expect(res.status).toBe(403);
  });

  test("a guest can delete their own comment, and it drops out of their list", async () => {
    const id = await createForEdit("guest-del");
    const del = await call(req(`/agent/sessions/${publicSessionId}/guest-comments/${id}?guest_id=guest-del`, "DELETE"));
    expect(del.status).toBe(200);
    const list = await call(
      req(`/agent/sessions/${publicSessionId}/guest-comments?file=index.html&guest_id=guest-del`),
    );
    const rows = (await list.json()) as Array<{ id: string }>;
    expect(rows.some((r) => r.id === id)).toBe(false);
  });

  test("edit and delete require a guest_id", async () => {
    const id = await createForEdit("guest-needs-id");
    const patch = await call(
      req(`/agent/sessions/${publicSessionId}/guest-comments/${id}`, "PATCH", { text: "no guest id" }),
    );
    expect(patch.status).toBe(400);
    const del = await call(req(`/agent/sessions/${publicSessionId}/guest-comments/${id}`, "DELETE"));
    expect(del.status).toBe(400);
  });
});
