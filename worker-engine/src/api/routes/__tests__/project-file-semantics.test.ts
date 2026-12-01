/**
 * Route tests for /project-files/:id/semantics — happy + error/edge per
 * route (§16 sibling pattern).
 */

import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { createProjectFileSemanticsRoutes } from "../project-file-semantics.ts";

function ctx(): AuthContext {
  return {
    userId: USER,
    email: "u@example.com",
    name: "u",
    userRole: "user",
    sessionToken: "token",
    teamId: TEAM,
    teamName: "T",
    teamRole: "owner",
  };
}

const TEAM = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const PROJECT = "33333333-3333-4333-8333-333333333333";
const FILE = "44444444-4444-4444-8444-444444444444";

interface FakeQueryHandler {
  match: (sql: string) => boolean;
  rows: unknown[] | ((params: unknown[]) => unknown[]);
}

function makePool(handlers: FakeQueryHandler[]): PgPool {
  const txn = async (sql: string, params: unknown[] = []) => {
    for (const h of handlers) {
      if (h.match(sql)) {
        const rows = typeof h.rows === "function" ? h.rows(params) : h.rows;
        return { rows };
      }
    }
    return { rows: [] };
  };
  return {
    query: txn,
    connect: async () => ({ query: txn, release: () => undefined }),
  } as unknown as PgPool;
}

const PROJECT_PASSTHROUGH = [
  // projectIdFromFileId resolver looks up file → project_id.
  {
    match: (s: string) => s.includes("SELECT pf.project_id") && s.includes("FROM project_files pf"),
    rows: [{ project_id: PROJECT }],
  },
  // withProjectAccess → load project row. Now unscoped on team_id.
  {
    match: (s: string) => s.includes("FROM projects") && s.includes("WHERE id = $1"),
    rows: [
      {
        id: PROJECT,
        team_id: TEAM,
        status: "active",
        visibility: "private",
        default_access: "none",
        created_by: USER,
      },
    ],
  },
  {
    match: (s: string) => s.includes("FROM project_collaborators") && s.includes("AND user_id = $2"),
    rows: [],
  },
  {
    match: (s: string) => s.includes("EXISTS") && s.includes("FROM tasks") && s.includes("created_by = $2"),
    rows: [{ exists: false }],
  },
] as FakeQueryHandler[];

const AUTH = {
  Authorization: "Bearer x",
};

const SEM_ROW = {
  file_id: FILE,
  asset_class: "logo",
  authority: "strict_reuse",
  reuse_policy: "strict_reuse",
  classified_by: "user",
  classified_at: "2026-05-03T12:00:00.000Z",
  metadata: {},
  updated_at: "2026-05-03T12:00:00.000Z",
};

describe("createProjectFileSemanticsRoutes", () => {
  test("putSemantics writes user override and returns the row", async () => {
    const captured: { classifiedBy?: string } = {};
    const pool = makePool([
      ...PROJECT_PASSTHROUGH,
      {
        match: (s) => s.includes("SELECT id FROM project_files") && s.includes("upload_status = 'active'"),
        rows: [{ id: FILE }],
      },
      {
        match: (s) => s.includes("INSERT INTO project_file_semantics"),
        rows: (params) => {
          captured.classifiedBy = params[4] as string;
          return [SEM_ROW];
        },
      },
    ]);
    const routes = createProjectFileSemanticsRoutes(pool);
    const res = await routes.putSemantics(
      new Request(`http://localhost/project-files/${FILE}/semantics`, {
        method: "PUT",
        headers: AUTH,
        body: JSON.stringify({
          asset_class: "logo",
          authority: "strict_reuse",
          reuse_policy: "strict_reuse",
        }),
      }),
      ctx(),
    );
    expect(res.status).toBe(200);
    expect(captured.classifiedBy).toBe("user");
    const body = (await res.json()) as {
      semantics: {
        classified_by: string;
        classified_at: string;
        metadata: Record<string, unknown>;
        updated_at: string;
      };
    };
    expect(body.semantics.classified_by).toBe("user");
    // UI Valibot schema requires the audit columns; PUT must echo them or
    // FileSemanticsControls reports "API schema mismatch" on every save.
    expect(body.semantics.classified_at).toBe("2026-05-03T12:00:00.000Z");
    expect(body.semantics.metadata).toEqual({});
    expect(body.semantics.updated_at).toBe("2026-05-03T12:00:00.000Z");
  });

  test("putSemantics rejects unknown asset_class with 400", async () => {
    const pool = makePool(PROJECT_PASSTHROUGH);
    const routes = createProjectFileSemanticsRoutes(pool);
    let threw = false;
    try {
      await routes.putSemantics(
        new Request(`http://localhost/project-files/${FILE}/semantics`, {
          method: "PUT",
          headers: AUTH,
          body: JSON.stringify({
            asset_class: "supernova",
            authority: "strict_reuse",
            reuse_policy: "strict_reuse",
          }),
        }),
        ctx(),
      );
    } catch (err) {
      threw = true;
      expect((err as Error).message).toMatch(/asset_class/);
    }
    expect(threw).toBe(true);
  });

  test("putSemantics returns 404 when file is soft-deleted between resolve and write", async () => {
    const pool = makePool([
      ...PROJECT_PASSTHROUGH,
      {
        match: (s) => s.includes("SELECT id FROM project_files") && s.includes("upload_status = 'active'"),
        rows: [],
      },
    ]);
    const routes = createProjectFileSemanticsRoutes(pool);
    let threw = false;
    try {
      await routes.putSemantics(
        new Request(`http://localhost/project-files/${FILE}/semantics`, {
          method: "PUT",
          headers: AUTH,
          body: JSON.stringify({
            asset_class: "logo",
            authority: "strict_reuse",
            reuse_policy: "strict_reuse",
          }),
        }),
        ctx(),
      );
    } catch (err) {
      threw = true;
      expect((err as { statusCode: number }).statusCode).toBe(404);
    }
    expect(threw).toBe(true);
  });

  test("deleteSemantics returns 204 even when no row existed (idempotent)", async () => {
    const pool = makePool([
      ...PROJECT_PASSTHROUGH,
      { match: (s) => s.includes("DELETE FROM project_file_semantics"), rows: [] },
    ]);
    const routes = createProjectFileSemanticsRoutes(pool);
    const res = await routes.deleteSemantics(
      new Request(`http://localhost/project-files/${FILE}/semantics`, {
        method: "DELETE",
        headers: AUTH,
      }),
      ctx(),
    );
    expect(res.status).toBe(204);
  });

  test("deleteSemantics clears existing row", async () => {
    const pool = makePool([
      ...PROJECT_PASSTHROUGH,
      {
        match: (s) => s.includes("DELETE FROM project_file_semantics"),
        rows: [{ file_id: FILE }],
      },
    ]);
    const routes = createProjectFileSemanticsRoutes(pool);
    const res = await routes.deleteSemantics(
      new Request(`http://localhost/project-files/${FILE}/semantics`, {
        method: "DELETE",
        headers: AUTH,
      }),
      ctx(),
    );
    expect(res.status).toBe(204);
  });

  test("getSemantics returns the row when present", async () => {
    const pool = makePool([
      ...PROJECT_PASSTHROUGH,
      { match: (s) => s.includes("SELECT id FROM project_files"), rows: [{ id: FILE }] },
      {
        match: (s) => s.includes("SELECT file_id, asset_class"),
        rows: [SEM_ROW],
      },
    ]);
    const routes = createProjectFileSemanticsRoutes(pool);
    const res = await routes.getSemantics(
      new Request(`http://localhost/project-files/${FILE}/semantics`, { headers: AUTH }),
      ctx(),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { semantics: { asset_class: string } | null };
    expect(body.semantics?.asset_class).toBe("logo");
  });

  test("getSemantics returns null when file is unclassified", async () => {
    const pool = makePool([
      ...PROJECT_PASSTHROUGH,
      { match: (s) => s.includes("SELECT id FROM project_files"), rows: [{ id: FILE }] },
      { match: (s) => s.includes("SELECT file_id, asset_class"), rows: [] },
    ]);
    const routes = createProjectFileSemanticsRoutes(pool);
    const res = await routes.getSemantics(
      new Request(`http://localhost/project-files/${FILE}/semantics`, { headers: AUTH }),
      ctx(),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { semantics: unknown };
    expect(body.semantics).toBeNull();
  });

  test("listClassifiedFiles returns rows ordered by authority precedence", async () => {
    const pool = makePool([
      ...PROJECT_PASSTHROUGH,
      {
        match: (s) => s.includes("FROM project_file_semantics pfs") && s.includes("JOIN project_files"),
        rows: [
          {
            file_id: "f1",
            file_name: "logo.png",
            folder_name: "Logo",
            asset_class: "logo",
            authority: "strict_reuse",
            reuse_policy: "strict_reuse",
            classified_by: "heuristic",
          },
          {
            file_id: "f2",
            file_name: "Cosmica.woff2",
            folder_name: "Fonts",
            asset_class: "font",
            authority: "canonical",
            reuse_policy: "reusable",
            classified_by: "user",
          },
        ],
      },
    ]);
    const routes = createProjectFileSemanticsRoutes(pool);
    const res = await routes.listClassifiedFiles(
      new Request(`http://localhost/projects/${PROJECT}/classified-files`, { headers: AUTH }),
      ctx(),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { files: Array<{ file_name: string; authority: string }> };
    expect(body.files.length).toBe(2);
    expect(body.files[0]?.file_name).toBe("logo.png");
    expect(body.files[0]?.authority).toBe("strict_reuse");
  });
});
