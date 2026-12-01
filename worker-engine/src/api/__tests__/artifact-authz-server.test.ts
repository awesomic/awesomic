import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer, type ServerDeps } from "../server.ts";

const TEAM_A = "00000000-0000-4000-8000-0000000000a1";
const TEAM_B = "00000000-0000-4000-8000-0000000000b1";
const USER_OWNER = "00000000-0000-4000-8000-000000000101";
const USER_OTHER = "00000000-0000-4000-8000-000000000202";
const USER_TEAMMATE = "00000000-0000-4000-8000-000000000203";
const USER_COLLABORATOR = "00000000-0000-4000-8000-000000000204";
const TASK_ID = "00000000-0000-4000-8000-000000000301";
const PRIVATE_PROJECT_ID = "00000000-0000-4000-8000-000000000302";
const PRIVATE_RUN_ID = "00000000-0000-4000-8000-000000000401";
const PUBLISHED_RUN_ID = "00000000-0000-4000-8000-000000000402";
const IMPORT_ID = "00000000-0000-4000-8000-000000000501";

const artifactsRoot = resolve(process.cwd(), "artifacts");

describe("artifact static authorization", () => {
  beforeAll(async () => {
    await writeArtifact(PRIVATE_RUN_ID, "private artifact");
    await writeArtifact(PUBLISHED_RUN_ID, "published artifact");
    await mkdir(resolve(artifactsRoot, "_imports", IMPORT_ID), { recursive: true });
    await writeFile(resolve(artifactsRoot, "_imports", IMPORT_ID, "README.md"), "private import");
  });

  afterAll(async () => {
    await rm(resolve(artifactsRoot, PRIVATE_RUN_ID), { recursive: true, force: true });
    await rm(resolve(artifactsRoot, PUBLISHED_RUN_ID), { recursive: true, force: true });
    await rm(resolve(artifactsRoot, "_imports", IMPORT_ID), { recursive: true, force: true });
  });

  test("requires a real session for private artifacts even when REQUIRE_AUTH is disabled", async () => {
    const server = createTestServer();
    try {
      const res = await server.server.fetch(
        new Request(`http://test/artifacts/${PRIVATE_RUN_ID}/ui_design/index.html`),
      );
      expect(res.status).toBe(401);
    } finally {
      server.stop();
    }
  });

  test("rejects authenticated callers outside the run's team", async () => {
    const server = createTestServer();
    try {
      const res = await server.server.fetch(
        new Request(`http://test/artifacts/${PRIVATE_RUN_ID}/ui_design/index.html`, {
          headers: authHeaders("other-token"),
        }),
      );
      expect(res.status).toBe(403);
    } finally {
      server.stop();
    }
  });

  test("allows the run owner to read private artifacts", async () => {
    const server = createTestServer();
    try {
      const res = await server.server.fetch(
        new Request(`http://test/artifacts/${PRIVATE_RUN_ID}/ui_design/index.html`, {
          headers: authHeaders("owner-token"),
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("private artifact");
    } finally {
      server.stop();
    }
  });

  test("allows project collaborators to read private artifacts", async () => {
    const server = createTestServer();
    try {
      const res = await server.server.fetch(
        new Request(`http://test/artifacts/${PRIVATE_RUN_ID}/ui_design/index.html`, {
          headers: authHeaders("collaborator-token"),
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("private artifact");
    } finally {
      server.stop();
    }
  });

  test("rejects non-collaborator teammates for private project artifacts", async () => {
    const server = createTestServer();
    try {
      const res = await server.server.fetch(
        new Request(`http://test/artifacts/${PRIVATE_RUN_ID}/ui_design/index.html`, {
          headers: authHeaders("teammate-token"),
        }),
      );
      expect(res.status).toBe(403);
    } finally {
      server.stop();
    }
  });

  test("a run an approved Trend points at is not public: Trends never serve a run folder", async () => {
    const server = createTestServer({ publishedRunIds: new Set([PUBLISHED_RUN_ID]) });
    try {
      const res = await server.server.fetch(
        new Request(`http://test/artifacts/${PUBLISHED_RUN_ID}/ui_design/index.html`),
      );
      expect(res.status).toBe(401);
      expect(await res.text()).not.toContain("published artifact");
    } finally {
      server.stop();
    }
  });

  test("applies the same run ownership check to ZIP and PDF artifact exports", async () => {
    const server = createTestServer();
    try {
      const zip = await server.server.fetch(
        new Request(`http://test/artifacts/${PRIVATE_RUN_ID}/ui_design/archive.zip`, {
          headers: authHeaders("other-token"),
        }),
      );
      const pdf = await server.server.fetch(
        new Request(`http://test/artifacts/${PRIVATE_RUN_ID}/export/pdf`, {
          headers: authHeaders("other-token"),
        }),
      );
      expect(zip.status).toBe(403);
      expect(pdf.status).toBe(403);
    } finally {
      server.stop();
    }
  });

  test("authorizes _imports files through the owning task", async () => {
    const server = createTestServer();
    try {
      const denied = await server.server.fetch(
        new Request(`http://test/artifacts/_imports/${IMPORT_ID}/README.md`, {
          headers: authHeaders("other-token"),
        }),
      );
      const allowed = await server.server.fetch(
        new Request(`http://test/artifacts/_imports/${IMPORT_ID}/README.md`, {
          headers: authHeaders("owner-token"),
        }),
      );
      expect(denied.status).toBe(403);
      expect(allowed.status).toBe(200);
      expect(await allowed.text()).toContain("private import");
    } finally {
      server.stop();
    }
  });
});

async function writeArtifact(runId: string, text: string): Promise<void> {
  const phaseDir = resolve(artifactsRoot, runId, "ui_design");
  await mkdir(phaseDir, { recursive: true });
  await writeFile(resolve(phaseDir, "index.html"), `<!doctype html><p>${text}</p>`);
}

function authHeaders(token: string): HeadersInit {
  return { Authorization: `Bearer ${token}` };
}

function createTestServer(options: { publishedRunIds?: Set<string> } = {}) {
  return createServer({
    pool: new ArtifactAuthzPool(options.publishedRunIds ?? new Set()) as unknown as ServerDeps["pool"],
    redis: {} as unknown as ServerDeps["redis"],
    eventBus: {} as unknown as ServerDeps["eventBus"],
    eventStore: {} as unknown as ServerDeps["eventStore"],
    port: 0,
    requireAuth: false,
  });
}

class ArtifactAuthzPool {
  constructor(private readonly publishedRunIds: Set<string>) {}

  async query(sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    if (sql.includes("FROM gallery_items")) {
      const runId = typeof params[0] === "string" ? params[0] : null;
      const rows = runId
        ? this.publishedRunIds.has(runId)
          ? [{ run_id: runId }]
          : []
        : [...this.publishedRunIds].map((id) => ({ run_id: id }));
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("FROM sessions s")) {
      const rows = sessionRows(String(params[0] ?? ""));
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("FROM runs r") && sql.includes("JOIN tasks t")) {
      const rows = [PRIVATE_RUN_ID, PUBLISHED_RUN_ID].includes(String(params[0]))
        ? [{ created_by: USER_OWNER, team_id: TEAM_A, project_id: PRIVATE_PROJECT_ID }]
        : [];
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("SELECT task_id FROM imports WHERE id = $1")) {
      const rows = params[0] === IMPORT_ID ? [{ task_id: TASK_ID }] : [];
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("FROM projects") && sql.includes("WHERE id = $1 AND status = 'active'")) {
      const rows =
        params[0] === PRIVATE_PROJECT_ID
          ? [
              {
                team_id: TEAM_A,
                status: "active",
                visibility: "private",
                default_access: "edit",
                created_by: USER_OWNER,
              },
            ]
          : [];
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("FROM project_collaborators")) {
      const rows = params[0] === PRIVATE_PROJECT_ID && params[1] === USER_COLLABORATOR ? [{ role: "viewer" }] : [];
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("SELECT EXISTS") && sql.includes("FROM tasks") && sql.includes("created_by = $2")) {
      return { rows: [{ exists: false }], rowCount: 1 };
    }

    if (sql.includes("SELECT created_by, team_id")) {
      const rows =
        params[0] === TASK_ID ? [{ created_by: USER_OWNER, team_id: TEAM_A, project_id: PRIVATE_PROJECT_ID }] : [];
      return { rows, rowCount: rows.length };
    }

    return { rows: [], rowCount: 0 };
  }
}

function sessionRows(token: string): unknown[] {
  if (token === "owner-token") {
    return [sessionRow({ userId: USER_OWNER, teamId: TEAM_A })];
  }
  if (token === "teammate-token") {
    return [sessionRow({ userId: USER_TEAMMATE, teamId: TEAM_A })];
  }
  if (token === "collaborator-token") {
    return [sessionRow({ userId: USER_COLLABORATOR, teamId: TEAM_A })];
  }
  if (token === "other-token") {
    return [sessionRow({ userId: USER_OTHER, teamId: TEAM_B })];
  }
  return [];
}

function sessionRow(input: { userId: string; teamId: string }) {
  return {
    user_id: input.userId,
    email: `${input.userId}@example.test`,
    name: "Test User",
    user_role: "user",
    team_id: input.teamId,
    team_name: "Team",
    team_role: "member",
  };
}
