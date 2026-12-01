import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@/agent/session.ts";
import { createServer, type ServerDeps } from "../server.ts";

describe("agent cwd server routes", () => {
  let root: string;
  let session: AgentSession;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "agent-cwd-server-"));
    const cwdPath = join(root, "cwd");
    await mkdir(join(cwdPath, "images"), { recursive: true });
    await mkdir(join(cwdPath, "slides/slide-01"), { recursive: true });
    await mkdir(join(cwdPath, "AI Workshop/slides/slide-01"), { recursive: true });
    await mkdir(join(cwdPath, "deliverables"), { recursive: true });
    await mkdir(join(cwdPath, "videos"), { recursive: true });
    await mkdir(join(cwdPath, ".context/task-context"), { recursive: true });
    await mkdir(join(cwdPath, ".codex"), { recursive: true });
    await writeFile(join(cwdPath, "index.html"), '<img src="images/hero.png">', "utf-8");
    await writeFile(join(cwdPath, "images/hero.png"), "image-bytes", "utf-8");
    await writeFile(join(cwdPath, "slides/slide-01/index.html"), "<h1>public slide</h1>", "utf-8");
    await writeFile(join(cwdPath, "AI Workshop/slides/slide-01/index.html"), "<h1>AI Workshop slide</h1>", "utf-8");
    await writeFile(join(cwdPath, "deliverables/final.zip"), new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
    await writeFile(join(cwdPath, "videos/launch.mp4"), new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]));
    await writeFile(join(cwdPath, "brief.md"), "private brief", "utf-8");
    await writeFile(join(cwdPath, "private.html"), "<h1>private</h1>", "utf-8");
    await writeFile(join(cwdPath, ".context/task-context/secret.txt"), "context secret", "utf-8");
    await writeFile(join(cwdPath, ".codex/config.toml"), "provider secret", "utf-8");
    session = makeSession(cwdPath);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("serves public session files without auth when requireAuth is enabled", async () => {
    const server = createTestServer(session, { "slides/slide-01/index.html": "public" });

    try {
      const res = await server.server.fetch(
        new Request(`http://test/agent/sessions/${session.id}/files/slides/slide-01/index.html`),
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("<h1>public slide</h1>");
    } finally {
      server.stop();
    }
  });

  test("serves URL-encoded workspace paths with spaces", async () => {
    const path = "AI Workshop/slides/slide-01/index.html";
    const server = createTestServer(session, { [path]: "public" });

    try {
      const res = await server.server.fetch(
        new Request(`http://test/agent/sessions/${session.id}/files/AI%20Workshop/slides/slide-01/index.html`),
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("<h1>AI Workshop slide</h1>");
    } finally {
      server.stop();
    }
  });

  test("returns 404 for a physical slide excluded by a valid public bundle manifest", async () => {
    await mkdir(join(session.cwd_path, "slides/slide-12"), { recursive: true });
    await writeFile(join(session.cwd_path, "slides/slide-12/index.html"), "<h1>stale slide</h1>", "utf-8");
    await writeFile(
      join(session.cwd_path, "somic-artifacts.json"),
      JSON.stringify({
        previews: [{ path: "slides/slide-01/index.html", kind: "slide" }],
      }),
      "utf-8",
    );
    const server = createTestServer(session, { "slides/slide-01/index.html": "public" });

    try {
      const res = await server.server.fetch(
        new Request(`http://test/agent/sessions/${session.id}/files/slides/slide-12/index.html`),
      );

      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("stale slide");
    } finally {
      server.stop();
    }
  });

  test("rejects URL-encoded traversal before reading workspace files", async () => {
    const server = createTestServer(session, {});

    try {
      const res = await server.server.fetch(
        new Request(`http://test/agent/sessions/${session.id}/files/%2E%2E%2Fbrief.md`),
      );

      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain("private brief");
    } finally {
      server.stop();
    }
  });

  test.each([
    [".context/task-context/secret.txt", "%2Econtext/task-context/secret.txt", "context secret"],
    [".codex/config.toml", "%2Ecodex/config.toml", "provider secret"],
  ])("denies URL-encoded platform path %s through the mounted public route", async (path, encodedPath, secret) => {
    const server = createTestServer(session, { [path]: "public" });

    try {
      const res = await server.server.fetch(
        new Request(`http://test/agent/sessions/${session.id}/files/${encodedPath}`),
      );

      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain(secret);
    } finally {
      server.stop();
    }
  });

  test("denies URL-encoded provider state across mounted read, download, share, and write routes", async () => {
    const path = ".codex/config.toml";
    const encodedPath = "%2Ecodex/config.toml";
    const pool = new AgentCwdServerPool(session, { [path]: "public" });
    const server = createTestServer(session, { [path]: "public" }, pool);
    const authHeaders = { Authorization: "Bearer owner-token" };

    try {
      const requests = [
        new Request(`http://test/agent/sessions/${session.id}/files/${encodedPath}`),
        new Request(`http://test/agent/sessions/${session.id}/files/${encodedPath}/download`),
        new Request(`http://test/agent/sessions/${session.id}/file-shares/${encodedPath}`),
        new Request(`http://test/agent/sessions/${session.id}/file-shares/${encodedPath}`, {
          method: "PATCH",
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ visibility: "public" }),
        }),
        new Request(`http://test/agent/sessions/${session.id}/files/${encodedPath}`, {
          method: "PUT",
          headers: authHeaders,
          body: "replacement",
        }),
      ];

      for (const request of requests) {
        const res = await server.server.fetch(request);
        expect(res.status).toBe(403);
        expect(await res.text()).not.toContain("provider secret");
      }
      expect(pool.shareUpdateCount).toBe(0);
      expect(await Bun.file(join(session.cwd_path, path)).text()).toBe("provider secret");
    } finally {
      server.stop();
    }
  });

  test("serves root public index preview assets without exposing documents", async () => {
    const server = createTestServer(session, { "index.html": "public" });

    try {
      const image = await server.server.fetch(
        new Request(`http://test/agent/sessions/${session.id}/files/images/hero.png`),
      );
      const brief = await server.server.fetch(new Request(`http://test/agent/sessions/${session.id}/files/brief.md`));

      expect(image.status).toBe(200);
      expect(await image.text()).toBe("image-bytes");
      expect(brief.status).toBe(401);
    } finally {
      server.stop();
    }
  });

  test("serves ranged public video preview bytes through the mounted route", async () => {
    const server = createTestServer(session, { "videos/launch.mp4": "public" });

    try {
      const res = await server.server.fetch(
        new Request(`http://test/agent/sessions/${session.id}/files/videos/launch.mp4`, {
          headers: { Range: "bytes=0-3" },
        }),
      );

      expect(res.status).toBe(206);
      expect(res.headers.get("Content-Type")).toBe("video/mp4");
      expect(res.headers.get("Content-Range")).toBe("bytes 0-3/8");
      expect(res.headers.get("Content-Length")).toBe("4");
      expect(res.headers.get("Accept-Ranges")).toBe("bytes");
      expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([0, 1, 2, 3]);
    } finally {
      server.stop();
    }
  });

  test("keeps session file listing auth-gated when requireAuth is enabled", async () => {
    const server = createTestServer(session, { "slides/slide-01/index.html": "public" });

    try {
      const res = await server.server.fetch(new Request(`http://test/agent/sessions/${session.id}/files`));

      expect(res.status).toBe(401);
    } finally {
      server.stop();
    }
  });

  test("mounts public session file downloads when requireAuth is enabled", async () => {
    const server = createTestServer(session, { "deliverables/final.zip": "public" });

    try {
      const res = await server.server.fetch(
        new Request(`http://test/agent/sessions/${session.id}/files/deliverables/final.zip/download`),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("application/zip");
      expect(res.headers.get("Content-Length")).toBe("4");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="final.zip"');
      expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    } finally {
      server.stop();
    }
  });

  test("keeps unrelated GET routes auth-gated when requireAuth is enabled", async () => {
    const server = createTestServer(session, { "slides/slide-01/index.html": "public" });

    try {
      const res = await server.server.fetch(new Request("http://test/projects"));

      expect(res.status).toBe(401);
    } finally {
      server.stop();
    }
  });
});

function createTestServer(
  session: AgentSession,
  shareVisibility: Record<string, "private" | "team" | "public">,
  pool = new AgentCwdServerPool(session, shareVisibility),
) {
  return createServer({
    pool: pool as unknown as ServerDeps["pool"],
    redis: {} as unknown as ServerDeps["redis"],
    eventBus: {} as unknown as ServerDeps["eventBus"],
    eventStore: {} as unknown as ServerDeps["eventStore"],
    port: 0,
    requireAuth: true,
    agentSessionStore: {
      getById: async (id: string) => (id === session.id ? session : null),
    } as unknown as ServerDeps["agentSessionStore"],
  });
}

class AgentCwdServerPool {
  shareUpdateCount = 0;

  constructor(
    private readonly session: AgentSession,
    private readonly shareVisibility: Record<string, "private" | "team" | "public">,
  ) {}

  async query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("FROM agent_sessions")) {
      const rows =
        params[0] === this.session.id
          ? ([
              {
                task_id: this.session.task_id,
                cwd_path: this.session.cwd_path,
                created_by: "user-1",
                team_id: "team-1",
                project_id: null,
                chat_context_slug: "task-context",
              },
            ] as T[])
          : [];
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("FROM agent_session_file_shares")) {
      if (sql.includes("visibility = 'public'")) {
        const rows = Object.entries(this.shareVisibility)
          .filter(([, visibility]) => visibility === "public")
          .map(([path, visibility]) => ({ path, visibility })) as T[];
        return { rows, rowCount: rows.length };
      }

      const visibility = this.shareVisibility[String(params[1])];
      const rows = visibility ? ([{ visibility }] as T[]) : [];
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("FROM sessions s") && sql.includes("WHERE s.token = $1")) {
      const rows =
        params[0] === "owner-token"
          ? ([
              {
                user_id: "user-1",
                email: "owner@example.test",
                name: "Owner",
                avatar_url: null,
                user_role: "user",
                team_id: "team-1",
                team_name: "Team",
                team_role: "member",
              },
            ] as T[])
          : [];
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("INSERT INTO agent_session_file_shares")) {
      this.shareUpdateCount += 1;
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("FROM sessions s")) {
      return { rows: [], rowCount: 0 };
    }

    return { rows: [], rowCount: 0 };
  }

  async connect() {
    return {
      query: async <T>(sql: string) => {
        if (sql.includes("SELECT task_id") && sql.includes("FROM agent_sessions")) {
          return { rows: [{ task_id: this.session.task_id }] as T[], rowCount: 1 };
        }
        if (sql.includes("SELECT id FROM tasks")) {
          return { rows: [{ id: this.session.task_id }] as T[], rowCount: 1 };
        }
        if (sql.includes("FROM agent_sessions s") && sql.includes("FOR UPDATE OF s")) {
          return {
            rows: [
              {
                id: this.session.id,
                task_id: this.session.task_id,
                cwd_path: this.session.cwd_path,
                status: this.session.status,
                chat_context_slug: "task-context",
              },
            ] as T[],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };
  }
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
