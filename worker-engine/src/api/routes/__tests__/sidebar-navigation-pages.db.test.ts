/**
 * Which chats each sidebar page holds, against real rows. Chat pages and chat search read each
 * project's newest rows through a capped lateral (one per project, the cursor applied inside it).
 * The contract that shape must keep: per project, newest activity first and the larger id first on
 * a tie, a page at most `SIDEBAR_CHAT_LIMIT` long, and a cursor that resumes exactly after the last
 * row shown — including when that row ties with the next one. Two projects hold more than a page
 * each, with ties placed on the page boundary; the expected pages are computed here from the rows.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { getTestPool, isDbReachable, type PgPool } from "../../../__tests__/setup.ts";
import { createSidebarNavigationRoutes, SIDEBAR_CHAT_LIMIT, SIDEBAR_SEARCH_LIMIT } from "../sidebar-navigation.ts";

const DB_AVAILABLE = await isDbReachable();
const CHATS_PER_PROJECT = 2 * SIDEBAR_CHAT_LIMIT + 5;
const BASE = Date.parse("2026-04-01T00:00:00.000Z");

describe.skipIf(!DB_AVAILABLE)("sidebar chat pages and search pages (database)", () => {
  let pool: PgPool;
  const tag = randomUUID().slice(0, 8);
  const teamId = randomUUID();
  const viewerId = randomUUID();
  const otherId = randomUUID();
  const projectIds = [randomUUID(), randomUUID()];
  /** Every viewer-owned chat per project, newest first, as the sidebar must order them. */
  const expected = new Map<string, string[]>();
  /** Every viewer-owned chat across both projects, in search order. */
  let searchOrder: string[] = [];
  const ctx: AuthContext = {
    userId: viewerId,
    email: `viewer-${tag}@sidebar-pages.test`,
    name: "Viewer",
    avatarUrl: null,
    userRole: "user",
    sessionToken: "token",
    teamId,
    teamName: null,
    teamRole: "member",
  };

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query("INSERT INTO teams (id, name, slug) VALUES ($1, 'Pages', $2)", [teamId, `pages-${tag}`]);
    for (const [id, label] of [
      [viewerId, "viewer"],
      [otherId, "other"],
    ] as const) {
      await pool.query("INSERT INTO users (id, email, name, email_verified, team_id) VALUES ($1, $2, $3, TRUE, $4)", [
        id,
        `${label}-${tag}@sidebar-pages.test`,
        label,
        teamId,
      ]);
      await pool.query("INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')", [id, teamId]);
    }
    const rows: { id: string; at: number }[] = [];
    for (const [index, projectId] of projectIds.entries()) {
      await pool.query("INSERT INTO projects (id, team_id, name, slug, created_by) VALUES ($1, $2, $3, $4, $5)", [
        projectId,
        teamId,
        `Board ${index}`,
        `board-${index}-${tag}`,
        viewerId,
      ]);
      const own: { id: string; at: number }[] = [];
      for (let k = 0; k < CHATS_PER_PROJECT; k++) {
        // Pairs share an instant, so rows 19/20 and 39/40 tie across each page boundary;
        // the second project sits half a minute later, so search interleaves the two.
        const at = BASE - Math.floor((k + 1) / 2) * 60_000 + index * 30_000;
        const id = randomUUID();
        own.push({ id, at });
        await pool.query(
          `INSERT INTO tasks (id, title, status, team_id, created_by, project_id, created_at, updated_at, last_activity_at)
           VALUES ($1, $2, 'running', $3, $4, $5, $6::timestamptz, $6::timestamptz, $6::timestamptz)`,
          [id, `pagechat ${index}-${k}`, teamId, viewerId, projectId, new Date(at).toISOString()],
        );
      }
      // Newer than every own chat, yet not the viewer's: it must never appear.
      await pool.query(
        `INSERT INTO tasks (title, status, team_id, created_by, project_id, created_at, updated_at, last_activity_at)
         VALUES ('pagechat other', 'running', $1, $2, $3, $4::timestamptz, $4::timestamptz, $4::timestamptz)`,
        [teamId, otherId, projectId, new Date(BASE + 3_600_000).toISOString()],
      );
      const byActivity = (a: { id: string; at: number }, b: { id: string; at: number }) =>
        b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
      expected.set(
        projectId,
        [...own].sort(byActivity).map((row) => row.id),
      );
      rows.push(...own);
    }
    searchOrder = rows.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)).map((row) => row.id);
  });

  afterAll(async () => {
    await pool.query("DELETE FROM tasks WHERE team_id = $1", [teamId]).catch(() => undefined);
    await pool.query("DELETE FROM projects WHERE team_id = $1", [teamId]).catch(() => undefined);
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [[viewerId, otherId]]).catch(() => undefined);
    await pool.query("DELETE FROM teams WHERE id = $1", [teamId]).catch(() => undefined);
  });

  const pageOf = (ids: string[], page: number, size: number) => ids.slice(page * size, (page + 1) * size);

  test("a project's chat pages follow activity then id, and the cursor resumes after a tie", async () => {
    const routes = createSidebarNavigationRoutes(pool);
    for (const projectId of projectIds) {
      const all = expected.get(projectId) ?? [];
      let cursor: string | null = null;
      const pages: string[][] = [];
      do {
        const query: string = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
        const response = await routes.listProjectChats(
          new Request(`http://studio.test/sidebar-navigation/projects/${projectId}/chats${query}`),
          ctx,
        );
        const body = (await response.json()) as { chats: { id: string }[]; next_cursor: string | null };
        pages.push(body.chats.map((chat) => chat.id));
        cursor = body.next_cursor;
      } while (cursor && pages.length < 10);
      expect(pages).toEqual([0, 1, 2].map((page) => pageOf(all, page, SIDEBAR_CHAT_LIMIT)));
    }
  });

  test("the sidebar list opens each expanded project on its first page and hands over its cursor", async () => {
    const routes = createSidebarNavigationRoutes(pool);
    const response = await routes.list(
      new Request(`http://studio.test/sidebar-navigation?expanded_project_ids=${projectIds.join(",")}`),
      ctx,
    );
    const body = (await response.json()) as {
      projects: { id: string; chats?: { id: string }[]; chats_next_cursor?: string | null }[];
    };
    for (const projectId of projectIds) {
      const project = body.projects.find((candidate) => candidate.id === projectId);
      const all = expected.get(projectId) ?? [];
      expect(project?.chats?.map((chat) => chat.id)).toEqual(pageOf(all, 0, SIDEBAR_CHAT_LIMIT));
      const next = await routes.listProjectChats(
        new Request(
          `http://studio.test/sidebar-navigation/projects/${projectId}/chats?cursor=${encodeURIComponent(project?.chats_next_cursor ?? "")}`,
        ),
        ctx,
      );
      const nextBody = (await next.json()) as { chats: { id: string }[] };
      expect(nextBody.chats.map((chat) => chat.id)).toEqual(pageOf(all, 1, SIDEBAR_CHAT_LIMIT));
    }
  });

  test("search pages interleave both projects in activity order and the cursor resumes exactly", async () => {
    const routes = createSidebarNavigationRoutes(pool);
    let cursor: string | null = null;
    const pages: string[][] = [];
    do {
      const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
      const response = await routes.search(
        new Request(`http://studio.test/sidebar-navigation/search?q=pagechat${query}`),
        ctx,
      );
      const body = (await response.json()) as { matches: { kind: string; id: string }[]; next_cursor: string | null };
      expect(body.matches.every((match) => match.kind === "chat")).toBe(true);
      pages.push(body.matches.map((match) => match.id));
      cursor = body.next_cursor;
    } while (cursor && pages.length < 10);
    const pageCount = Math.ceil(searchOrder.length / SIDEBAR_SEARCH_LIMIT);
    expect(pages).toEqual(
      Array.from({ length: pageCount }, (_, page) => pageOf(searchOrder, page, SIDEBAR_SEARCH_LIMIT)),
    );
  });
});
