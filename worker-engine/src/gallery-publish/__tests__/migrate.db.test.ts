import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "../../__tests__/setup.ts";
import { markGalleryItemNoSource, migrateGalleryItem } from "../migrate.ts";
import { findLatestReadyGalleryPublish } from "../store.ts";

const DB_AVAILABLE = await isDbReachable();
const ACTOR = { kind: "runner", principal: "gallery-migrate-test" } as const;

async function seedGalleryItem(client: PgClient, title = "Legacy showcase"): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO gallery_items (title, status, is_published) VALUES ($1, 'approved', TRUE) RETURNING id`,
    [title],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error("seedGalleryItem: INSERT returned no id");
  return id;
}

/** gallery_publishes.source_run_id has a real FK to runs(id) — seed the full chain. */
async function seedRun(client: PgClient): Promise<string> {
  const team = await client.query<{ id: string }>(
    `INSERT INTO teams (name, slug) VALUES ('gallery-migrate', 'gallery-migrate-' || gen_random_uuid()) RETURNING id`,
  );
  const project = await client.query<{ id: string }>(
    `INSERT INTO projects (team_id, name, slug) VALUES ($1, 'gallery-migrate-proj', 'gallery-migrate-' || gen_random_uuid()) RETURNING id`,
    [team.rows[0]?.id],
  );
  const task = await client.query<{ id: string }>(`INSERT INTO tasks (project_id) VALUES ($1) RETURNING id`, [
    project.rows[0]?.id,
  ]);
  const run = await client.query<{ id: string }>(
    `INSERT INTO runs (task_id, idempotency_key, role) VALUES ($1, 'gallery-migrate-' || gen_random_uuid(), 'researcher') RETURNING id`,
    [task.rows[0]?.id],
  );
  const id = run.rows[0]?.id;
  if (!id) throw new Error("seedRun: INSERT returned no id");
  return id;
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function freshDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function fakeAgentCwd(files: Record<string, string>) {
  return {
    async read(_req: Request, _sessionId: string, relPath: string) {
      return relPath in files ? new Response(files[relPath], { status: 200 }) : new Response(null, { status: 404 });
    },
    // biome-ignore lint/suspicious/noExplicitAny: minimal test double for the AgentCwd interface
  } as any;
}

describe.skipIf(!DB_AVAILABLE)("migrateGalleryItem — run-artifact source (real Postgres)", () => {
  let pool: PgPool;
  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("a resolvable run freezes to ready, never activates", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const runId = await seedRun(client);
      const artifactsDir = await freshDir("gallery-migrate-artifacts-");
      const publishRoot = await freshDir("gallery-migrate-publish-");
      await mkdir(join(artifactsDir, runId, "ui_design"), { recursive: true });
      await writeFile(join(artifactsDir, runId, "ui_design", "index.html"), "<h1>hi</h1>");

      const p = client as unknown as PgPool;
      const outcome = await migrateGalleryItem(
        p,
        publishRoot,
        galleryItemId,
        { kind: "run", runId, artifactsDir },
        ACTOR,
      );

      expect(outcome.outcome).toBe("ready");
      const item = await client.query<{ active_publish_id: string | null; unrecoverable_reason: string | null }>(
        `SELECT active_publish_id, unrecoverable_reason FROM gallery_items WHERE id = $1`,
        [galleryItemId],
      );
      expect(item.rows[0]).toEqual({ active_publish_id: null, unrecoverable_reason: null });
      expect((await findLatestReadyGalleryPublish(p, galleryItemId))?.id).not.toBeNull();
    });
  });

  test("a run with no resolvable phase is recorded unrecoverable", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const artifactsDir = await freshDir("gallery-migrate-artifacts-");
      const publishRoot = await freshDir("gallery-migrate-publish-");
      const p = client as unknown as PgPool;

      const outcome = await migrateGalleryItem(
        p,
        publishRoot,
        galleryItemId,
        { kind: "run", runId: "ghost-run", artifactsDir },
        ACTOR,
      );

      expect(outcome).toEqual({ outcome: "unrecoverable", reason: "GALLERY_MIGRATION_NO_RESOLVABLE_PHASE" });
      const item = await client.query<{ unrecoverable_reason: string | null }>(
        `SELECT unrecoverable_reason FROM gallery_items WHERE id = $1`,
        [galleryItemId],
      );
      expect(item.rows[0]?.unrecoverable_reason).toBe("GALLERY_MIGRATION_NO_RESOLVABLE_PHASE");
    });
  });

  test("a run with a missing referenced asset is recorded unrecoverable with the preflight code", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const runId = await seedRun(client);
      const artifactsDir = await freshDir("gallery-migrate-artifacts-");
      const publishRoot = await freshDir("gallery-migrate-publish-");
      await mkdir(join(artifactsDir, runId, "ui_design"), { recursive: true });
      await writeFile(join(artifactsDir, runId, "ui_design", "index.html"), '<img src="images/ghost.png">');
      const p = client as unknown as PgPool;

      const outcome = await migrateGalleryItem(
        p,
        publishRoot,
        galleryItemId,
        { kind: "run", runId, artifactsDir },
        ACTOR,
      );

      expect(outcome).toEqual({ outcome: "unrecoverable", reason: "GALLERY_PREFLIGHT_MISSING_DEPENDENCY" });
      const publish = await client.query<{ status: string; failure_code: string | null }>(
        `SELECT status, failure_code FROM gallery_publishes WHERE gallery_item_id = $1`,
        [galleryItemId],
      );
      expect(publish.rows[0]).toEqual({ status: "failed", failure_code: "GALLERY_PREFLIGHT_MISSING_DEPENDENCY" });
    });
  });

  test("a run that loads a file of a type no copy carries is unrecoverable, not retried every run", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const runId = await seedRun(client);
      const artifactsDir = await freshDir("gallery-migrate-artifacts-");
      const publishRoot = await freshDir("gallery-migrate-publish-");
      await mkdir(join(artifactsDir, runId, "ui_design"), { recursive: true });
      await writeFile(
        join(artifactsDir, runId, "ui_design", "index.html"),
        '<link rel="preload" href="notes.md" as="fetch">',
      );
      await writeFile(join(artifactsDir, runId, "ui_design", "notes.md"), "internal notes");
      const p = client as unknown as PgPool;

      const outcome = await migrateGalleryItem(
        p,
        publishRoot,
        galleryItemId,
        { kind: "run", runId, artifactsDir },
        ACTOR,
      );

      expect(outcome).toEqual({ outcome: "unrecoverable", reason: "GALLERY_PREFLIGHT_UNSHAREABLE_TYPE" });
    });
  });

  test("a run whose originals are file:// paths is unrecoverable, not endlessly retryable", async () => {
    // The plan's "Solutions" case, measured in the rehearsal: its HTML points at
    // file:// video and images. No rerun can ever fetch those, so retrying
    // forever would be dishonest — it needs a backup, not a retry.
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const runId = await seedRun(client);
      const artifactsDir = await freshDir("gallery-migrate-artifacts-");
      const publishRoot = await freshDir("gallery-migrate-publish-");
      await mkdir(join(artifactsDir, runId, "ui_design"), { recursive: true });
      await writeFile(
        join(artifactsDir, runId, "ui_design", "index.html"),
        '<img src="file:///Users/designer/Desktop/hero.png">',
      );
      const p = client as unknown as PgPool;

      const outcome = await migrateGalleryItem(
        p,
        publishRoot,
        galleryItemId,
        { kind: "run", runId, artifactsDir },
        ACTOR,
      );

      expect(outcome).toEqual({ outcome: "unrecoverable", reason: "GALLERY_PREFLIGHT_REJECTED_SCHEME" });
      const item = await client.query<{ unrecoverable_reason: string | null; active_publish_id: string | null }>(
        `SELECT unrecoverable_reason, active_publish_id FROM gallery_items WHERE id = $1`,
        [galleryItemId],
      );
      expect(item.rows[0]).toEqual({
        unrecoverable_reason: "GALLERY_PREFLIGHT_REJECTED_SCHEME",
        active_publish_id: null,
      });
    });
  });

  test("a run with a fixable rejection (protocol-relative URL) is just 'failed', not unrecoverable — retryable", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const runId = await seedRun(client);
      const artifactsDir = await freshDir("gallery-migrate-artifacts-");
      const publishRoot = await freshDir("gallery-migrate-publish-");
      await mkdir(join(artifactsDir, runId, "ui_design"), { recursive: true });
      // Scheme-ambiguous, so still rejected — unlike a plain https ref, which
      // now passes through uncopied.
      await writeFile(join(artifactsDir, runId, "ui_design", "index.html"), '<img src="//cdn.example.com/x.png">');
      const p = client as unknown as PgPool;

      const outcome = await migrateGalleryItem(
        p,
        publishRoot,
        galleryItemId,
        { kind: "run", runId, artifactsDir },
        ACTOR,
      );

      expect(outcome.outcome).toBe("failed");
      const item = await client.query<{ unrecoverable_reason: string | null }>(
        `SELECT unrecoverable_reason FROM gallery_items WHERE id = $1`,
        [galleryItemId],
      );
      expect(item.rows[0]?.unrecoverable_reason).toBeNull();
    });
  });

  test("rerunning a resolvable run is idempotent — same publish reused", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const runId = await seedRun(client);
      const artifactsDir = await freshDir("gallery-migrate-artifacts-");
      const publishRoot = await freshDir("gallery-migrate-publish-");
      await mkdir(join(artifactsDir, runId, "ui_design"), { recursive: true });
      await writeFile(join(artifactsDir, runId, "ui_design", "index.html"), "<h1>hi</h1>");
      const p = client as unknown as PgPool;
      const source = { kind: "run" as const, runId, artifactsDir };

      const first = await migrateGalleryItem(p, publishRoot, galleryItemId, source, ACTOR);
      const second = await migrateGalleryItem(p, publishRoot, galleryItemId, source, ACTOR);

      expect(first.outcome).toBe("ready");
      expect(second.outcome).toBe("ready");
      if (first.outcome !== "ready" || second.outcome !== "ready") return;
      expect(second.publishId).toBe(first.publishId);

      const readyCount = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM gallery_publishes WHERE gallery_item_id = $1 AND status = 'ready'`,
        [galleryItemId],
      );
      expect(readyCount.rows[0]?.count).toBe("1");
    });
  });
});

describe.skipIf(!DB_AVAILABLE)("migrateGalleryItem — session source (real Postgres)", () => {
  let pool: PgPool;
  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("a resolvable session source freezes to ready", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const publishRoot = await freshDir("gallery-migrate-publish-");
      const p = client as unknown as PgPool;

      const outcome = await migrateGalleryItem(
        p,
        publishRoot,
        galleryItemId,
        {
          kind: "session",
          sessionId: "sess-1",
          file: "index.html",
          agentCwd: fakeAgentCwd({ "index.html": "<h1>hi</h1>" }),
        },
        ACTOR,
      );

      expect(outcome.outcome).toBe("ready");
    });
  });
});

describe.skipIf(!DB_AVAILABLE)("markGalleryItemNoSource (real Postgres)", () => {
  let pool: PgPool;
  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("records the item as unrecoverable with the no-source reason", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const p = client as unknown as PgPool;

      const outcome = await markGalleryItemNoSource(p, galleryItemId);
      expect(outcome).toEqual({ outcome: "unrecoverable", reason: "GALLERY_MIGRATION_NO_SOURCE" });

      const item = await client.query<{ unrecoverable_reason: string | null }>(
        `SELECT unrecoverable_reason FROM gallery_items WHERE id = $1`,
        [galleryItemId],
      );
      expect(item.rows[0]?.unrecoverable_reason).toBe("GALLERY_MIGRATION_NO_SOURCE");
    });
  });
});
