/**
 * Trends v2 social behavior inside the core Gallery handlers: viewer-aware
 * public reads, models on submissions, and the copy record on clone.
 */
import { describe, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

mock.module("@/tools/page-screenshot.ts", () => ({ capturePageScreenshot: async () => null }));
const { createGalleryHandlers } = await import("./gallery.ts");

type Query = { sql: string; values: unknown[] };
const VIEWER = "55555555-5555-4555-8555-555555555555";
const signedIn = { userId: VIEWER, userRole: "user" } as never;
const anonymous = { userId: "", userRole: "user" } as never;

function recordingPool(rowsFor: (sql: string, values: unknown[]) => unknown[] = () => []) {
  const queries: Query[] = [];
  const query = async (sql: string, values: unknown[] = []) => {
    queries.push({ sql, values });
    return { rows: rowsFor(sql, values) };
  };
  return { pool: { query, connect: async () => ({ query, release() {} }) } as never, queries };
}

describe("public reads know the signed-in viewer", () => {
  test("the list passes the viewer to liked_by_me and keeps that response out of shared caches", async () => {
    const { pool, queries } = recordingPool();
    const handlers = createGalleryHandlers(pool, null, "/tmp/unused");

    const mine = await handlers.handleListPublished(new Request("http://localhost/trends?limit=5"), signedIn);
    const list = queries.find(({ sql }) => sql.includes("ORDER BY"));
    expect(list?.values).toEqual([VIEWER, 5, 0]);
    expect(list?.sql).toContain("viewer_like.user_id = $1::uuid");
    expect(mine.headers.get("Cache-Control")).toBe("private");
    expect(mine.headers.get("Vary")).toBe("Cookie, Authorization");

    queries.length = 0;
    const theirs = await handlers.handleListPublished(new Request("http://localhost/trends?limit=5"), anonymous);
    expect(queries.find(({ sql }) => sql.includes("ORDER BY"))?.values).toEqual([null, 5, 0]);
    // An anonymous body is the same for everyone: browsers may reuse it briefly.
    expect(theirs.headers.get("Cache-Control")).toBe("private, max-age=60");
    expect(theirs.headers.get("Vary")).toBe("Cookie, Authorization");
  });

  test("the detail read does the same", async () => {
    const row = {
      id: "item-1",
      title: "Orbit",
      run_id: "run-1",
      like_count: 4,
      liked_by_me: true,
      submitted_by_viewer: true,
      copy_count: 1,
    };
    const { pool, queries } = recordingPool((sql) => (sql.includes("FROM gallery_items gi") ? [row] : []));
    const handlers = createGalleryHandlers(pool, null, "/tmp/unused");

    const mine = await handlers.handleGetPublished(new Request("http://localhost/trends/item-1"), "item-1", signedIn);
    expect(queries[0]?.values).toEqual(["item-1", VIEWER]);
    expect(queries[0]?.sql).toContain("viewer_like.user_id = $2::uuid");
    expect(queries[0]?.sql).toContain("COALESCE(gi.submitted_by = $2::uuid, FALSE) AS submitted_by_viewer");
    expect(await mine.json()).toMatchObject({
      item: { like_count: 4, liked_by_me: true, submitted_by_viewer: true, copy_count: 1 },
    });
    expect(mine.headers.get("Cache-Control")).toBe("private");

    const theirs = await handlers.handleGetPublished(new Request("http://localhost/trends/item-1"), "item-1");
    expect(queries[1]?.values).toEqual(["item-1", null]);
    expect(theirs.headers.get("Cache-Control")).toBe("private, max-age=60");
  });
});

describe("models on submissions", () => {
  const submit = (models: unknown) =>
    new Request("http://localhost/trends/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://studio.example.test/tasks/x", title: "Orbit", models }),
    });

  test("a submission stores the models in catalog form", async () => {
    const { pool, queries } = recordingPool((sql) => (sql.includes("INSERT INTO gallery_items") ? [{ id: "i" }] : []));
    const response = await createGalleryHandlers(pool).handleSubmitGeneration(
      submit(["claude", "google/gemini-3.1-flash-image"]),
      signedIn,
    );
    expect(response.status).toBe(201);
    const insert = queries.find(({ sql }) => sql.includes("INSERT INTO gallery_items"));
    expect(insert?.sql).toContain("$8::jsonb");
    expect(insert?.values[7]).toBe(JSON.stringify(["claude-code", "google/gemini-3.1-flash-image"]));
  });

  test("an unknown model is dropped and the submission still lands", async () => {
    const { pool, queries } = recordingPool((sql) => (sql.includes("INSERT INTO gallery_items") ? [{ id: "i" }] : []));
    const response = await createGalleryHandlers(pool).handleSubmitGeneration(submit(["nope", "codex"]), signedIn);
    expect(response.status).toBe(201);
    const insert = queries.find(({ sql }) => sql.includes("INSERT INTO gallery_items"));
    expect(insert?.values[7]).toBe(JSON.stringify(["codex"]));
  });

  test("admins edit models and see them in the admin list", async () => {
    const admin = { userId: VIEWER, userRole: "admin" } as never;
    const { pool, queries } = recordingPool((sql) => (sql.includes("UPDATE gallery_items") ? [{ id: "i" }] : []));
    const handlers = createGalleryHandlers(pool);
    await handlers.handleUpdateItem(
      new Request("http://localhost/admin/gallery/i", { method: "PATCH", body: JSON.stringify({ models: ["codex"] }) }),
      admin,
      "i",
    );
    const update = queries.find(({ sql }) => sql.includes("UPDATE gallery_items"));
    expect(update?.sql).toContain("models = $1::jsonb");
    expect(update?.values[0]).toBe(JSON.stringify(["codex"]));

    await handlers.handleListAll(new Request("http://localhost/admin/gallery"), admin);
    expect(queries.find(({ sql }) => sql.includes("latest_cover"))?.sql).toContain("gi.models");
  });
});

describe("clone records who copied a trend", () => {
  const PROJECT = "11111111-1111-4111-8111-111111111111";
  const ITEM = "22222222-2222-4222-8222-222222222222";
  const TEAM = "44444444-4444-4444-8444-444444444444";
  const AUTHOR = "66666666-6666-4666-8666-666666666666";

  /**
   * A frozen-copy clone against fakes. `replay` makes the Idempotency-Key
   * already name a completed copy; `shareOnly` leaves the item without a
   * frozen copy, so the clone fails after the copy record.
   */
  async function clone(opts: { submittedBy: string; replay?: boolean; shareOnly?: boolean }) {
    const root = await mkdtemp(join(tmpdir(), "gallery-copy-record-"));
    const taskId = crypto.randomUUID();
    const projectCwd = join(root, "projects", PROJECT);
    await mkdir(join(root, ITEM, "bundles", "abc", "content"), { recursive: true });
    await writeFile(join(root, ITEM, "bundles", "abc", "content", "index.html"), "<h1>Frozen</h1>");
    const client: string[] = [];
    const copies: unknown[][] = [];
    const taskMessages: unknown[][] = [];
    const agentMessages: unknown[][] = [];
    const receipt = { state: "completed", item_id: ITEM, project_id: PROJECT, source_path: "." };
    const query = async (sql: string, values: unknown[] = []) => {
      client.push(sql);
      if (sql.includes("INSERT INTO gallery_item_copies")) copies.push(values);
      if (sql.includes("INSERT INTO task_messages")) taskMessages.push(values);
      if (sql.includes("INSERT INTO agent_messages")) agentMessages.push(values);
      if (sql.includes("SELECT id FROM projects")) return { rows: [{ id: PROJECT }] };
      if (sql.includes("FROM project_workspace_rollout_state"))
        return { rows: [{ origin: "native_project", state: "applied" }] };
      if (sql.includes("workspace_model_enabled"))
        return { rows: [{ project_id: PROJECT, workspace_model_enabled: true }] };
      if (sql.includes("FROM tasks t") && sql.includes("LEFT JOIN LATERAL")) {
        return {
          rows: opts.replay
            ? [
                {
                  id: taskId,
                  title: "T",
                  status: "draft",
                  created_by: VIEWER,
                  project_id: PROJECT,
                  cwd_path: projectCwd,
                  provider_options: { gallery_clone_receipt: receipt },
                },
              ]
            : [],
        };
      }
      if (sql.includes("JOIN gallery_publishes")) {
        return { rows: opts.shareOnly ? [] : [{ id: "publish-1", manifest_hash: "abc", entry_path: "index.html" }] };
      }
      if (sql.includes("FROM gallery_items") && sql.includes("access_type")) {
        const share = "/share/agent/source-session/preview?file=index.html";
        return {
          rows: [
            {
              id: ITEM,
              title: "T",
              submitted_url: share,
              access_type: "free",
              is_published: true,
              status: "approved",
              created_at: new Date().toISOString(),
              submitted_by: opts.submittedBy,
              prompt: "private maker prompt",
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO tasks")) {
        return {
          rows: [
            {
              id: taskId,
              title: "T",
              status: "draft",
              created_at: new Date(),
              updated_at: new Date(),
              team_id: TEAM,
              created_by: VIEWER,
              project_id: PROJECT,
              brief: "",
              creator_name: null,
            },
          ],
        };
      }
      if (sql.includes("SELECT id FROM tasks")) return { rows: [{ id: taskId }] };
      if (sql.includes("SELECT id FROM agent_sessions")) return { rows: [{ id: "s" }] };
      if (sql.includes("INSERT INTO agent_sessions"))
        return { rows: [{ id: "s", task_id: taskId, provider: "claude", cwd_path: projectCwd, status: "idle" }] };
      return { rows: [] };
    };
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("SELECT id, team_id, status, visibility")) {
          return {
            rows: [{ team_id: TEAM, status: "active", visibility: "team", default_access: "edit", created_by: VIEWER }],
          };
        }
        if (sql.includes("SELECT team_id FROM projects")) return { rows: [{ team_id: TEAM }] };
        return { rows: [] };
      },
      connect: async () => ({ query, release() {} }),
    } as never;
    const ctx = { userId: VIEWER, userRole: "user", teamId: TEAM, teamRole: "owner" } as never;
    const request = new Request(`http://localhost/trends/${ITEM}/clone`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": taskId },
      body: JSON.stringify({ project_id: PROJECT }),
    });
    try {
      const outcome = await createGalleryHandlers(pool, null, root, root)
        .handleCloneItem(request, ctx, ITEM)
        .then(
          (response) => response.status,
          (error: Error) => error,
        );
      return { outcome, copies, client, taskMessages, agentMessages };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  test("a fresh copy records the copier once, inside the committed clone transaction", async () => {
    const { outcome, copies, client, taskMessages, agentMessages } = await clone({ submittedBy: AUTHOR });
    expect(outcome).toBe(201);
    expect(copies).toEqual([[ITEM, VIEWER]]);
    const recordAt = client.findIndex((sql) => sql.includes("INSERT INTO gallery_item_copies"));
    expect(client.slice(0, recordAt)).toContain("BEGIN");
    expect(client.slice(recordAt)).toContain("COMMIT");
    expect(taskMessages).toEqual([[expect.any(String), 'Remixed from "T"']]);
    expect(agentMessages).toHaveLength(1);
    expect(JSON.parse(String(agentMessages[0]?.[2]))).toMatchObject({ text: 'Remixed from "T"' });
    expect(JSON.stringify({ taskMessages, agentMessages })).not.toContain("private maker prompt");
  });

  test("a replayed request, or the author copying their own trend, records nothing", async () => {
    const replay = await clone({ submittedBy: AUTHOR, replay: true });
    expect(replay.outcome).toBe(201);
    expect(replay.copies).toEqual([]);
    const own = await clone({ submittedBy: VIEWER });
    expect(own.outcome).toBe(201);
    expect(own.copies).toEqual([]);
  });

  test("a clone that fails after the record rolls it back", async () => {
    const { outcome, copies, client } = await clone({ submittedBy: AUTHOR, shareOnly: true });
    expect(outcome).toMatchObject({ statusCode: 400 });
    expect(copies).toHaveLength(1);
    const recordAt = client.findIndex((sql) => sql.includes("INSERT INTO gallery_item_copies"));
    expect(client.slice(recordAt)).toContain("ROLLBACK");
    expect(client).not.toContain("COMMIT");
  });
});

describe("the category sections read caches like the list", () => {
  test("anonymous may be cached briefly; signed in stays private", async () => {
    const { createGallerySectionHandlers } = await import("./gallery-sections.ts");
    const { pool } = recordingPool();
    const sections = createGallerySectionHandlers(pool);

    const theirs = await sections.handleListSections(new Request("http://localhost/trends/sections"), anonymous);
    expect(theirs.headers.get("Cache-Control")).toBe("private, max-age=60");
    expect(theirs.headers.get("Vary")).toBe("Cookie, Authorization");

    const mine = await sections.handleListSections(new Request("http://localhost/trends/sections"), signedIn);
    expect(mine.headers.get("Cache-Control")).toBe("private");
  });
});
