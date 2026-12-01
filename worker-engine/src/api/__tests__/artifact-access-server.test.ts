import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ARTIFACT_PATHS } from "@/shared/index.ts";
import { createServer, type ServerDeps } from "../server.ts";

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "22222222-2222-4222-8222-222222222222";
const PUBLISHED_RUN_ID = "33333333-3333-4333-8333-333333333333";
const PROJECT_ID = "77777777-7777-4777-8777-777777777777";
const USER_ID = "44444444-4444-4444-8444-444444444444";
const TEAM_ID = "55555555-5555-4555-8555-555555555555";
const OTHER_TEAM_ID = "66666666-6666-4666-8666-666666666666";

const ARTIFACTS_DIR = join(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);
const writtenRoots = new Set<string>();

describe("artifact static access", () => {
  afterEach(async () => {
    await Promise.all([...writtenRoots].map((root) => rm(join(ARTIFACTS_DIR, root), { recursive: true, force: true })));
    writtenRoots.clear();
  });

  test("blocks unauthenticated private task-root artifacts even when requireAuth is disabled", async () => {
    await writeArtifact(TASK_ID, "index.html");
    const server = createTestServer();

    try {
      const res = await server.server.fetch(new Request(`http://studio.test/artifacts/${TASK_ID}/index.html`));
      expect(res.status).toBe(401);
    } finally {
      server.stop();
    }
  });

  test("allows the artifact owner to load task-root artifacts", async () => {
    await writeArtifact(TASK_ID, "index.html");
    const server = createTestServer();

    try {
      const res = await server.server.fetch(
        new Request(`http://studio.test/artifacts/${TASK_ID}/index.html`, {
          headers: { Authorization: "Bearer owner-token" },
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("<!doctype html><html><body>ok</body></html>");
    } finally {
      server.stop();
    }
  });

  test("blocks authenticated users outside the artifact team", async () => {
    await writeArtifact(TASK_ID, "index.html");
    const server = createTestServer({ authTeamId: OTHER_TEAM_ID, authUserId: "77777777-7777-4777-8777-777777777777" });

    try {
      const res = await server.server.fetch(
        new Request(`http://studio.test/artifacts/${TASK_ID}/index.html`, {
          headers: { Authorization: "Bearer other-token" },
        }),
      );
      expect(res.status).toBe(403);
    } finally {
      server.stop();
    }
  });

  test("allows admins to load private run artifacts", async () => {
    await writeArtifact(RUN_ID, "ui_design/index.html");
    const server = createTestServer({ authRole: "admin", authTeamId: null });

    try {
      const res = await server.server.fetch(
        new Request(`http://studio.test/artifacts/${RUN_ID}/ui_design/index.html`, {
          headers: { Authorization: "Bearer admin-token" },
        }),
      );
      expect(res.status).toBe(200);
    } finally {
      server.stop();
    }
  });

  test("a run a published Trend points at is not public", async () => {
    await writeArtifact(PUBLISHED_RUN_ID, "ui_design/index.html");
    const server = createTestServer({ publishedRunIds: [PUBLISHED_RUN_ID] });

    try {
      const res = await server.server.fetch(
        new Request(`http://studio.test/artifacts/${PUBLISHED_RUN_ID}/ui_design/index.html`),
      );
      expect(res.status).toBe(401);
    } finally {
      server.stop();
    }
  });

  test("a request that only looks like the worker's own loopback read gets no access", async () => {
    await writeArtifact(RUN_ID, "ui_design/index.html");
    const server = createTestServer();

    try {
      for (const init of [{}, { headers: { "x-forwarded-for": "203.0.113.10" } }]) {
        for (const host of ["127.0.0.1:3000", "localhost:3000", "[::1]:3000"]) {
          const res = await server.server.fetch(
            new Request(`http://${host}/artifacts/${RUN_ID}/ui_design/index.html`, init),
          );
          expect({ host, status: res.status }).toEqual({ host, status: 401 });
        }
      }
    } finally {
      server.stop();
    }
  });
});

async function writeArtifact(rootId: string, relPath: string): Promise<void> {
  const fullPath = join(ARTIFACTS_DIR, rootId, relPath);
  await mkdir(join(fullPath, ".."), { recursive: true });
  await writeFile(fullPath, "<!doctype html><html><body>ok</body></html>");
  writtenRoots.add(rootId);
}

function createTestServer(
  options: {
    authRole?: "admin" | "user";
    authTeamId?: string | null;
    authUserId?: string;
    publishedRunIds?: string[];
  } = {},
) {
  return createServer({
    pool: fakePool(options) as unknown as ServerDeps["pool"],
    redis: {} as unknown as ServerDeps["redis"],
    eventBus: {} as unknown as ServerDeps["eventBus"],
    eventStore: {} as unknown as ServerDeps["eventStore"],
    port: 0,
    requireAuth: false,
  });
}

function fakePool(options: {
  authRole?: "admin" | "user";
  authTeamId?: string | null;
  authUserId?: string;
  publishedRunIds?: string[];
}) {
  const published = new Set(options.publishedRunIds ?? []);
  const authUserId = options.authUserId ?? USER_ID;
  const authTeamId = options.authTeamId === undefined ? TEAM_ID : options.authTeamId;
  const authRole = options.authRole ?? "user";

  return {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("FROM gallery_items") && sql.includes("run_id IS NOT NULL")) {
        return { rows: [...published].map((run_id) => ({ run_id })), rowCount: published.size };
      }
      if (sql.includes("FROM gallery_items") && sql.includes("run_id = $1")) {
        return { rows: published.has(params?.[0] as string) ? [{ "?column?": 1 }] : [], rowCount: 0 };
      }
      if (sql.includes("FROM sessions s")) {
        return {
          rows: [
            {
              user_id: authUserId,
              email: "user@example.test",
              name: "User",
              user_role: authRole,
              team_id: authTeamId,
              team_name: authTeamId ? "Team" : null,
              team_role: authTeamId ? "member" : null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("SELECT created_by, team_id")) {
        return {
          rows: params?.[0] === TASK_ID ? [{ created_by: USER_ID, team_id: TEAM_ID, project_id: PROJECT_ID }] : [],
          rowCount: params?.[0] === TASK_ID ? 1 : 0,
        };
      }
      if (sql.includes("FROM runs r") && sql.includes("JOIN tasks t")) {
        return {
          rows: params?.[0] === RUN_ID ? [{ created_by: USER_ID, team_id: TEAM_ID, project_id: PROJECT_ID }] : [],
          rowCount: params?.[0] === RUN_ID ? 1 : 0,
        };
      }
      if (sql.includes("FROM projects") && sql.includes("WHERE id = $1 AND status = 'active'")) {
        return {
          rows:
            params?.[0] === PROJECT_ID
              ? [
                  {
                    team_id: TEAM_ID,
                    status: "active",
                    visibility: "private",
                    default_access: "edit",
                    created_by: USER_ID,
                  },
                ]
              : [],
          rowCount: params?.[0] === PROJECT_ID ? 1 : 0,
        };
      }
      if (sql.includes("FROM project_collaborators")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("SELECT EXISTS") && sql.includes("FROM tasks") && sql.includes("created_by = $2")) {
        return { rows: [{ exists: false }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}
