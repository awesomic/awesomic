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
import { createSessionCommentsHandler } from "../session-comments.ts";

const DB_AVAILABLE = await isDbReachable();

interface Actor {
  userId: string;
  teamId: string | null;
  teamRole: string | null;
  userRole?: string;
  name?: string;
}

function ctxFor(a: Actor): AuthContext {
  return {
    userId: a.userId,
    email: `${a.userId}@test.local`,
    name: a.name ?? "Viewer",
    avatarUrl: null,
    userRole: a.userRole ?? "user",
    sessionToken: "",
    teamId: a.teamId,
    teamName: null,
    teamRole: a.teamRole,
  };
}

function anonCtx(): AuthContext {
  return ctxFor({ userId: "", teamId: null, teamRole: null });
}

function req(path: string, method = "GET", body?: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe.skipIf(!DB_AVAILABLE)("createSessionCommentsHandler", () => {
  let pool: PgPool;
  let handle: (request: Request, ctx: AuthContext) => Promise<Response>;
  let cwdRoot: string;

  // teams
  let teamA: string; // owner + unrelated teammate
  let teamB: string; // external collaborators
  let teamC: string; // cross-team stranger
  // users
  let owner: Actor;
  let collabEditor: Actor;
  let collabViewer: Actor;
  let teammateNonCollab: Actor;
  let crossTeam: Actor;
  let admin: Actor;
  // projects + sessions
  let privateSession: string; // task in a private project
  let teamSession: string; // task in a team-visible project
  let publicSession: string; // private project chat whose index.html is shared publicly
  let unnamed: Actor; // a signed-in outsider whose profile has no name

  beforeAll(async () => {
    pool = await getTestPool();
    const store = createAgentSessionStore(pool);
    const cwd = createAgentCwdHandler(pool, store);
    const handler = createSessionCommentsHandler(pool, cwd);
    handle = (request: Request, ctx: AuthContext) => withErrorHandler((r: Request) => handler.handle(r, ctx))(request);

    teamA = randomUUID();
    teamB = randomUUID();
    teamC = randomUUID();
    cwdRoot = await mkdtemp(join(tmpdir(), "somic-session-comments-"));

    for (const [id, slug] of [
      [teamA, "team-a"],
      [teamB, "team-b"],
      [teamC, "team-c"],
    ] as const) {
      await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, $2, $3)`, [id, slug, `${slug}-${id}`]);
    }

    const ownerId = randomUUID();
    const editorId = randomUUID();
    const viewerId = randomUUID();
    const teammateId = randomUUID();
    const strangerId = randomUUID();
    const adminId = randomUUID();
    owner = { userId: ownerId, teamId: teamA, teamRole: "owner", name: "Owner" };
    collabEditor = { userId: editorId, teamId: teamB, teamRole: "member", name: "Editor" };
    collabViewer = { userId: viewerId, teamId: teamB, teamRole: "member", name: "Viewer" };
    teammateNonCollab = { userId: teammateId, teamId: teamA, teamRole: "member", name: "Teammate" };
    crossTeam = { userId: strangerId, teamId: teamC, teamRole: "member", name: "Stranger" };
    admin = { userId: adminId, teamId: teamC, teamRole: "member", userRole: "admin", name: "Admin" };
    unnamed = { userId: randomUUID(), teamId: teamC, teamRole: "member", name: "" };

    for (const [actor, team] of [
      [owner, teamA],
      [collabEditor, teamB],
      [collabViewer, teamB],
      [teammateNonCollab, teamA],
      [crossTeam, teamC],
      [admin, teamC],
      [unnamed, teamC],
    ] as const) {
      await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', $3, $4)`, [
        actor.userId,
        `${actor.userId}@test.local`,
        actor.name || null,
        team,
      ]);
    }

    const privateProject = randomUUID();
    const teamProject = randomUUID();
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, status)
       VALUES ($1, $2, 'Private', $4, 'private', 'view', $3, 'active')`,
      [privateProject, teamA, owner.userId, `private-${privateProject}`],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, status)
       VALUES ($1, $2, 'Team', $4, 'team', 'edit', $3, 'active')`,
      [teamProject, teamA, owner.userId, `team-${teamProject}`],
    );
    await pool.query(
      `INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor'), ($1, $3, 'viewer')`,
      [privateProject, collabEditor.userId, collabViewer.userId],
    );
    // The collaborators still belong to the project's team while working from their own.
    await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')`, [
      teamA,
      collabEditor.userId,
      collabViewer.userId,
    ]);

    const privateTask = randomUUID();
    const teamTask = randomUUID();
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, project_id, created_by, agent_provider)
       VALUES ($1, 'private', $2, $3, $4, 'claude')`,
      [privateTask, teamA, privateProject, owner.userId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, project_id, created_by, agent_provider)
       VALUES ($1, 'team', $2, $3, $4, 'claude')`,
      [teamTask, teamA, teamProject, owner.userId],
    );
    privateSession = randomUUID();
    teamSession = randomUUID();
    await pool.query(`INSERT INTO agent_sessions (id, task_id, cwd_path) VALUES ($1, $2, $3), ($4, $5, $3)`, [
      privateSession,
      privateTask,
      cwdRoot,
      teamSession,
      teamTask,
    ]);

    const publicTask = randomUUID();
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, project_id, created_by, agent_provider)
       VALUES ($1, 'public preview', $2, $3, $4, 'claude')`,
      [publicTask, teamA, privateProject, owner.userId],
    );
    publicSession = randomUUID();
    await pool.query(`INSERT INTO agent_sessions (id, task_id, cwd_path) VALUES ($1, $2, $3)`, [
      publicSession,
      publicTask,
      cwdRoot,
    ]);
    await pool.query(
      `INSERT INTO agent_session_file_shares (session_id, path, visibility, created_by)
       VALUES ($1, 'index.html', 'public', $2)`,
      [publicSession, owner.userId],
    );
  });

  afterAll(async () => {
    for (const id of [teamA, teamB, teamC]) await pool.query(`DELETE FROM teams WHERE id = $1`, [id]);
    await rm(cwdRoot, { recursive: true, force: true });
  });

  function create(sessionId: string, ctx: AuthContext, text: string, extra: Record<string, unknown> = {}) {
    return handle(req(`/agent/sessions/${sessionId}/comments`, "POST", { file: "index.html", text, ...extra }), ctx);
  }

  test("owner can comment on a private project's preview, authored as themselves", async () => {
    const res = await create(privateSession, ctxFor(owner), "owner note", { x: 10, y: 20 });
    expect(res.status).toBe(201);
    const row = (await res.json()) as Record<string, unknown>;
    expect(row.author_id).toBe(owner.userId);
    expect(row.author).toBe("Owner");
    expect(row.target_path).toBe("index.html");
  });

  test("a private-project collaborator (editor) can comment — the guest route 403s them", async () => {
    const res = await create(privateSession, ctxFor(collabEditor), "editor note");
    expect(res.status).toBe(201);
    expect(((await res.json()) as { author_id: string }).author_id).toBe(collabEditor.userId);
  });

  test("a private-project collaborator (viewer) can comment (view capability)", async () => {
    const res = await create(privateSession, ctxFor(collabViewer), "viewer note");
    expect(res.status).toBe(201);
  });

  test("an unrelated teammate of the private project cannot comment (Bug B on the comment path)", async () => {
    const res = await create(privateSession, ctxFor(teammateNonCollab), "should be blocked");
    expect(res.status).toBe(403);
  });

  test("a cross-team stranger cannot comment", async () => {
    const res = await create(privateSession, ctxFor(crossTeam), "stranger");
    expect(res.status).toBe(403);
  });

  test("a global admin can comment on any preview", async () => {
    const res = await create(privateSession, ctxFor(admin), "admin note");
    expect(res.status).toBe(201);
  });

  test("an anonymous caller is rejected (no project access)", async () => {
    const res = await create(privateSession, anonCtx(), "anon");
    expect(res.status).toBe(401);
  });

  test("a team-visible project's preview is commentable by any team member", async () => {
    const res = await create(teamSession, ctxFor(teammateNonCollab), "team note");
    expect(res.status).toBe(201);
  });

  test("a cross-team user cannot comment on a team-visible project of another team", async () => {
    const res = await create(teamSession, ctxFor(crossTeam), "stranger team");
    expect(res.status).toBe(403);
  });

  test("list returns the whole thread on the file (not just the caller's own)", async () => {
    const res = await handle(req(`/agent/sessions/${privateSession}/comments?file=index.html`), ctxFor(collabEditor));
    expect(res.status).toBe(200);
    const rows = (await res.json()) as Array<{ author_id: string | null }>;
    const authors = new Set(rows.map((r) => r.author_id));
    // owner + editor + viewer + admin all left a comment above.
    expect(authors.has(owner.userId)).toBe(true);
    expect(authors.has(collabEditor.userId)).toBe(true);
    expect(rows.every((r) => r.author_id !== null)).toBe(true);
  });

  test("list requires the file query param", async () => {
    const res = await handle(req(`/agent/sessions/${privateSession}/comments`), ctxFor(owner));
    expect(res.status).toBe(400);
  });

  test("a reply must target a root comment on the same task", async () => {
    const root = await create(privateSession, ctxFor(owner), "root for reply", { x: 1, y: 2 });
    const rootId = ((await root.json()) as { id: string }).id;
    const reply = await create(privateSession, ctxFor(collabEditor), "a reply", { parentCommentId: rootId });
    expect(reply.status).toBe(201);
    expect(((await reply.json()) as { parent_comment_id: string }).parent_comment_id).toBe(rootId);

    const badParent = await create(privateSession, ctxFor(owner), "bad", { parentCommentId: randomUUID() });
    expect(badParent.status).toBe(404);
  });

  describe("a publicly shared preview", () => {
    function list(sessionId: string, ctx: AuthContext) {
      return handle(req(`/agent/sessions/${sessionId}/comments?file=index.html`), ctx);
    }

    test("an outsider sees only their own comments, never the team's thread", async () => {
      const team = await create(publicSession, ctxFor(owner), "internal: legal has not approved this copy");
      expect(team.status).toBe(201);
      const mine = await create(publicSession, ctxFor(crossTeam), "outsider note", { x: 5, y: 5 });
      expect(mine.status).toBe(201);

      const res = await list(publicSession, ctxFor(crossTeam));
      expect(res.status).toBe(200);
      const rows = (await res.json()) as Array<{ author_id: string | null; text: string }>;
      expect(rows.map((r) => r.text)).toEqual(["outsider note"]);
      expect(rows.every((r) => r.author_id === crossTeam.userId)).toBe(true);
    });

    test("a project member sees the whole thread, outsiders' comments included", async () => {
      const res = await list(publicSession, ctxFor(collabViewer));
      expect(res.status).toBe(200);
      const authors = new Set(((await res.json()) as Array<{ author_id: string }>).map((r) => r.author_id));
      expect(authors.has(owner.userId)).toBe(true);
      expect(authors.has(crossTeam.userId)).toBe(true);
    });

    test("an outsider cannot reply into a team member's thread", async () => {
      const root = await create(publicSession, ctxFor(owner), "team root", { x: 9, y: 9 });
      const rootId = ((await root.json()) as { id: string }).id;
      const reply = await create(publicSession, ctxFor(crossTeam), "injected reply", { parentCommentId: rootId });
      expect(reply.status).toBe(403);
    });

    test("an outsider can reply to their own comment; a member can reply to theirs", async () => {
      const root = await create(publicSession, ctxFor(crossTeam), "outsider root", { x: 3, y: 3 });
      const rootId = ((await root.json()) as { id: string }).id;
      const own = await create(publicSession, ctxFor(crossTeam), "outsider follow-up", { parentCommentId: rootId });
      expect(own.status).toBe(201);
      const member = await create(publicSession, ctxFor(owner), "owner answer", { parentCommentId: rootId });
      expect(member.status).toBe(201);
    });

    test("a commenter without a profile name is never labelled with their email", async () => {
      const res = await create(publicSession, ctxFor(unnamed), "no name");
      expect(res.status).toBe(201);
      const row = (await res.json()) as { author: string | null };
      expect(row.author).toBeNull();
    });
  });
});
