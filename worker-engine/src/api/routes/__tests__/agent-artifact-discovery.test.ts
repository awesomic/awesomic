import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, AgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { fakeProjectTreeFiles } from "@/project-files/__tests__/fake-project-tree-files.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import { createAgentArtifactDiscoveryHandler } from "../agent-artifact-discovery.ts";

const PROJECT = "12121212-1212-4212-8212-121212121212";
const SESSION = "56565656-5656-4565-8565-565656565656";
const TASK = "78787878-7878-4787-8787-787878787878";
const roots: string[] = [];
const ADMIN = { userId: "u", userRole: "admin", teamId: null } as unknown as AuthContext;

afterEach(async () => {
  configureDriveWriteThrough(null);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("artifact discovery for a Drive project", () => {
  test("lists what Files holds, not the frozen host copy", async () => {
    configureDriveWriteThrough({
      access: createFakeProjectDriveAccess({ bootstrapped: true }).access,
      isProjectOnDrive: async (projectId) => projectId === PROJECT,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async () => {},
      proxyOrigin: "https://worker.somic.test",
    });
    const root = await mkdtemp(join(tmpdir(), "discovery-drive-"));
    roots.push(root);
    const cwd = join(root, "projects", PROJECT);
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "old-page.html"), "<p>old host copy</p>");
    const files = fakeProjectTreeFiles(PROJECT, { "landing.html": "<h1>drive</h1>" }, (sql) =>
      sql.includes("FROM agent_sessions") ? { rows: [{ created_by: "u", team_id: null }] } : null,
    );
    const session = { id: SESSION, task_id: TASK, cwd_path: cwd } as AgentSession;
    const store = { getById: async () => session } as unknown as AgentSessionStore;

    const handler = createAgentArtifactDiscoveryHandler(files.pool as never, store, files.storage);
    const body = (await (await handler(new Request("http://x"), SESSION, ADMIN)).json()) as {
      items: Array<{ path: string }>;
    };

    expect(body.items.map((item) => item.path)).toEqual(["landing.html"]);
  });
});

describe("a chat asking for its artifacts many times at once (8 Oct: ~40 parallel scans of one chat)", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("warn");
  });
  afterEach(() => restoreLogLevel());

  function driveSession(files: Record<string, string>) {
    configureDriveWriteThrough({
      access: createFakeProjectDriveAccess({ bootstrapped: true }).access,
      isProjectOnDrive: async (projectId) => projectId === PROJECT,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async () => {},
      proxyOrigin: "https://worker.somic.test",
    });
    let scans = 0;
    const tree = fakeProjectTreeFiles(PROJECT, files, (sql) => {
      if (sql.includes("ORDER BY pf.updated_at DESC, pf.id DESC")) scans += 1;
      return sql.includes("FROM agent_sessions") ? { rows: [{ created_by: "u", team_id: null }] } : null;
    });
    const session = { id: SESSION, task_id: TASK, cwd_path: `/nonexistent/projects/${PROJECT}` } as AgentSession;
    const store = { getById: async () => session } as unknown as AgentSessionStore;
    const handler = createAgentArtifactDiscoveryHandler(tree.pool as never, store, tree.storage);
    return { handler, scans: () => scans };
  }

  test("ten simultaneous requests run at most one scan plus one rerun, and every caller gets the listing", async () => {
    const { handler, scans } = driveSession({ "landing.html": "<h1>drive</h1>" });
    const bodies = await Promise.all(
      Array.from(
        { length: 10 },
        async () =>
          (await (await handler(new Request("http://x"), SESSION, ADMIN)).json()) as { items: Array<{ path: string }> },
      ),
    );
    expect(scans()).toBeLessThanOrEqual(2);
    for (const body of bodies) expect(body.items.map((item) => item.path)).toEqual(["landing.html"]);
  });

  test("a scan that never ends is abandoned at its deadline with a warning naming the chat, and the next request scans afresh", async () => {
    configureDriveWriteThrough({
      access: createFakeProjectDriveAccess({ bootstrapped: true }).access,
      isProjectOnDrive: async (projectId) => projectId === PROJECT,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async () => {},
      proxyOrigin: "https://worker.somic.test",
    });
    const reached = Promise.withResolvers<void>();
    let scans = 0;
    const tree = fakeProjectTreeFiles(PROJECT, { "landing.html": "<h1>drive</h1>" }, (sql) => {
      if (sql.includes("FROM agent_sessions")) return { rows: [{ created_by: "u", team_id: null }] };
      if (!sql.includes("ORDER BY pf.updated_at DESC, pf.id DESC")) return null;
      scans += 1;
      if (scans > 1) return null;
      reached.resolve();
      // The first scan's listing query never answers.
      return new Promise<never>(() => {}) as never;
    });
    const session = { id: SESSION, task_id: TASK, cwd_path: `/nonexistent/projects/${PROJECT}` } as AgentSession;
    const store = { getById: async () => session } as unknown as AgentSessionStore;
    const handler = createAgentArtifactDiscoveryHandler(tree.pool as never, store, tree.storage);
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    jest.useFakeTimers();
    try {
      const stuck = handler(new Request("http://x"), SESSION, ADMIN).catch((error: Error) => error.message);
      await reached.promise;
      jest.advanceTimersByTime(180_000);
      expect(await stuck).toBe("gave up after 180000 ms");

      // The chat's files load again: this request starts its own scan instead of
      // waiting behind the stuck one.
      const body = (await (await handler(new Request("http://x"), SESSION, ADMIN)).json()) as {
        items: Array<{ path: string }>;
      };
      expect(body.items.map((item) => item.path)).toEqual(["landing.html"]);
      expect(scans).toBe(2);

      const warnings = stderr.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line) as { msg: string; session_id?: string })
        .filter((entry) => entry.msg.includes("artifact scan passed its deadline"));
      expect(warnings.map((entry) => entry.session_id)).toEqual([SESSION]);
    } finally {
      jest.useRealTimers();
      stderr.mockRestore();
    }
  });
});
