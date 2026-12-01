/**
 * Crawl worker integration test — runs the full job handler with a stub
 * crawler so we exercise the DB writes (project_url_imports lifecycle,
 * project_files inserts for kind='reference' + kind='file' logo,
 * project_file_semantics with reuse_policy='strict_reuse'), the
 * DESIGN.md rewrite path, and the SSE publish — without launching
 * Chromium.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import Redis from "ioredis";

import type { CrawlResult } from "@/lib/url-import/url-crawler.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "@/sandbox/project-drive-access.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getTestPool, isDbReachable, type PgPool, teardownPool } from "../../__tests__/setup.ts";
import { startCrawlWorker } from "../crawl-worker.ts";

const DB_AVAILABLE = await isDbReachable();
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6383";

function makeStubCrawl(domain: string): CrawlResult {
  const utf8 = (s: string) => new TextEncoder().encode(s);
  return {
    finalUrl: `https://${domain}/`,
    domain,
    title: "Stub Site",
    metaDescription: "Stubbed for tests.",
    html: "<html><body>stub</body></html>",
    cloneHtml: "<html><body>clone</body></html>",
    designTokens: { colors: { backgrounds: ["#fff"], text: ["#000"] }, typography: [] },
    sectionManifest: {
      sections: [
        {
          index: 1,
          tag: "header",
          headings: [],
          ctas: [],
          imageCount: 0,
          boundingBox: { y: 0, height: 100 },
        },
      ],
    },
    sectionScreenshots: [{ index: 1, filename: `${domain}-section-1.jpg`, bytes: utf8("jpgbytes") }],
    logoAssets: [
      {
        url: `https://${domain}/logo.svg`,
        filename: "logo.svg",
        source: "header_img",
        contentType: "image/svg+xml",
        bytes: utf8("<svg/>"),
      },
    ],
  };
}

async function waitFor<T>(check: () => Promise<T | null>, timeoutMs = 8000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe.skipIf(!DB_AVAILABLE)("crawl-worker", () => {
  let pool: PgPool;
  let redis: Redis;
  let teamId: string;
  let projectId: string;
  let userId: string;

  beforeAll(async () => {
    pool = await getTestPool();
    redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1, lazyConnect: true });
    try {
      await redis.connect();
    } catch {
      // Redis not reachable — fall back to in-memory shim is overkill;
      // skip the test by short-circuiting in beforeEach.
    }

    const u = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash)
       VALUES ('crawl-' || gen_random_uuid() || '@test.local', 'hash') RETURNING id`,
    );
    userId = u.rows[0]?.id as string;
    const t = await pool.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('crawl', 'crawl-' || gen_random_uuid()) RETURNING id`,
    );
    teamId = t.rows[0]?.id as string;
    const p = await pool.query<{ id: string }>(
      `INSERT INTO projects (team_id, name, slug, kind, status, created_by)
       VALUES ($1, 'crawl', 'crawl-' || gen_random_uuid(), 'standard', 'active', $2) RETURNING id`,
      [teamId, userId],
    );
    projectId = p.rows[0]?.id as string;
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM project_url_imports WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    if (redis.status === "ready") redis.disconnect();
    await teardownPool();
  });

  beforeEach(async () => {
    await pool.query(`DELETE FROM project_url_imports WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [projectId]);
  });

  test.skipIf(REDIS_URL === undefined)("processes a queued import end-to-end", async () => {
    const insert = await pool.query<{ id: string }>(
      `INSERT INTO project_url_imports (project_id, source_url, source_domain, status, created_by)
       VALUES ($1, 'https://stub.test/', 'stub.test', 'queued', $2) RETURNING id`,
      [projectId, userId],
    );
    const importId = insert.rows[0]?.id as string;

    const handle = startCrawlWorker({
      pool,
      redis,
      concurrency: 1,
      crawl: async () => makeStubCrawl("stub.test"),
      pollIntervalMs: 50,
    });

    try {
      const done = await waitFor(async () => {
        const r = await pool.query<{ status: string; asset_count: number }>(
          `SELECT status, asset_count FROM project_url_imports WHERE id = $1`,
          [importId],
        );
        const row = r.rows[0];
        return row && row.status === "done" ? row : null;
      });
      expect(done.status).toBe("done");
      expect(done.asset_count).toBeGreaterThan(0);
    } finally {
      await handle.shutdown();
    }

    // 3 reference artefacts (clone, tokens, manifest) + 1 section + 1 logo
    const refs = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM project_files WHERE project_id = $1 AND kind = 'reference'`,
      [projectId],
    );
    expect(Number(refs.rows[0]?.count ?? "0")).toBeGreaterThanOrEqual(4);

    const logos = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM project_files pf JOIN project_file_semantics pfs ON pfs.file_id = pf.id
        WHERE pf.project_id = $1 AND pfs.reuse_policy = 'strict_reuse' AND pfs.asset_class = 'logo'`,
      [projectId],
    );
    expect(Number(logos.rows[0]?.count ?? "0")).toBe(1);

    // DESIGN.md row should now exist for this project.
    const designMd = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM project_files WHERE project_id = $1 AND kind = 'design_md'`,
      [projectId],
    );
    expect(Number(designMd.rows[0]?.count ?? "0")).toBe(1);
  });

  test.skipIf(REDIS_URL === undefined)(
    "records partial status with real asset_count when post-persist DESIGN.md write throws",
    async () => {
      // Repro for a stripe.com crawl: persistArtefacts succeeded, the
      // step that ran AFTER it threw, the catch path wrote
      // `status='failed', asset_count=0` — but project_files held the rows
      // and the disk held the bytes. F09 dashboard then under-counted.
      const insert = await pool.query<{ id: string }>(
        `INSERT INTO project_url_imports (project_id, source_url, source_domain, status, created_by)
         VALUES ($1, 'https://partial.test/', 'partial.test', 'queued', $2) RETURNING id`,
        [projectId, userId],
      );
      const importId = insert.rows[0]?.id as string;

      const handle = startCrawlWorker({
        pool,
        redis,
        concurrency: 1,
        crawl: async () => makeStubCrawl("partial.test"),
        _writeDesignMd: async () => {
          // Simulate the post-persist crash that motivated the fix.
          // Mirrors the Playwright "Clipped area is either empty or
          // outside the resulting image" error class — happens AFTER
          // assets are on disk.
          throw new Error("Clipped area is either empty or outside the resulting image");
        },
      });

      try {
        const settled = await waitFor(async () => {
          const r = await pool.query<{ status: string; asset_count: number; error: string | null }>(
            `SELECT status, asset_count, error FROM project_url_imports WHERE id = $1`,
            [importId],
          );
          const row = r.rows[0];
          // 'partial' is the new terminal status this fix introduces.
          return row && (row.status === "partial" || row.status === "failed") ? row : null;
        });

        // Cure (root cause): asset_count must reflect what's actually
        // on disk, NOT silently reset to 0 by the catch path.
        expect(settled.status).toBe("partial");
        expect(settled.asset_count).toBeGreaterThan(0);
        // Error message is still surfaced — the user-facing classifier
        // covers "Clipped area …" via its generic catch-all branch.
        expect(settled.error).toBeTruthy();

        // Sanity: the rows the catch path used to lie about are still in
        // project_files. asset_count must equal what we can actually count.
        const persisted = await pool.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count
             FROM project_files
            WHERE project_id = $1 AND metadata->>'import_id' = $2`,
          [projectId, importId],
        );
        expect(Number(persisted.rows[0]?.count ?? "0")).toBe(settled.asset_count);
      } finally {
        await handle.shutdown();
      }
    },
  );

  test.skipIf(REDIS_URL === undefined)(
    "falls back to the template DESIGN.md builder when the LLM builder throws",
    async () => {
      // Regression bed for the LLM-fallback contract: when
      // buildDesignMdFromCrawlLLM throws (rate limit, malformed reply,
      // network), the worker MUST still produce a DESIGN.md via the
      // template builder — never fail the import outright.
      const insert = await pool.query<{ id: string }>(
        `INSERT INTO project_url_imports (project_id, source_url, source_domain, status, created_by)
         VALUES ($1, 'https://llm-fallback.test/', 'llm-fallback.test', 'queued', $2) RETURNING id`,
        [projectId, userId],
      );
      const importId = insert.rows[0]?.id as string;

      let llmCallCount = 0;
      const handle = startCrawlWorker({
        pool,
        redis,
        concurrency: 1,
        crawl: async () => makeStubCrawl("llm-fallback.test"),
        // apiKey present → worker tries LLM; stub throws → template runs.
        anthropicApiKey: "stub-key",
        buildLlmDesignMd: async () => {
          llmCallCount += 1;
          throw new Error("rate_limited");
        },
      });

      try {
        const done = await waitFor(async () => {
          const r = await pool.query<{ status: string; asset_count: number }>(
            `SELECT status, asset_count FROM project_url_imports WHERE id = $1`,
            [importId],
          );
          const row = r.rows[0];
          return row && row.status === "done" ? row : null;
        });
        expect(done.status).toBe("done");
        expect(done.asset_count).toBeGreaterThan(0);
      } finally {
        await handle.shutdown();
      }

      expect(llmCallCount).toBe(1);
      // Template fallback wrote a real DESIGN.md row — the import is not
      // allowed to leave the project without one.
      const designMd = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM project_files WHERE project_id = $1 AND kind = 'design_md'`,
        [projectId],
      );
      expect(Number(designMd.rows[0]?.count ?? "0")).toBe(1);
    },
  );

  test.skipIf(REDIS_URL === undefined)(
    "deletes every just-uploaded blob when the project disappears before database persistence",
    async () => {
      const temporaryProject = await pool.query<{ id: string }>(
        `INSERT INTO projects (team_id, name, slug, kind, status, created_by)
         VALUES ($1, 'crawl compensation', 'crawl-comp-' || gen_random_uuid(), 'standard', 'active', $2) RETURNING id`,
        [teamId, userId],
      );
      const temporaryProjectId = temporaryProject.rows[0]?.id as string;
      await pool.query(
        `INSERT INTO project_url_imports (project_id, source_url, source_domain, status, created_by)
         VALUES ($1, 'https://compensation.test/', 'compensation.test', 'queued', $2)`,
        [temporaryProjectId, userId],
      );
      let crawlStarted!: () => void;
      let releaseCrawl!: () => void;
      const started = new Promise<void>((resolve) => {
        crawlStarted = resolve;
      });
      const released = new Promise<void>((resolve) => {
        releaseCrawl = resolve;
      });
      const stored = new Set<string>();
      const deleted: string[] = [];
      const storage: StorageDriver = {
        kind: "local",
        async put(key) {
          stored.add(key);
          return { etag: `etag-${key}` };
        },
        async delete(key) {
          deleted.push(key);
          stored.delete(key);
        },
        async head(key) {
          return stored.has(key) ? { size: 1, etag: "etag", contentType: "application/octet-stream" } : null;
        },
        async getStream() {
          return new ReadableStream();
        },
        async copy() {},
      };
      const handle = startCrawlWorker({
        pool,
        redis,
        concurrency: 1,
        pollIntervalMs: 25,
        storage,
        crawl: async () => {
          crawlStarted();
          await released;
          return makeStubCrawl("compensation.test");
        },
        _writeDesignMd: async () => ({ fileId: crypto.randomUUID(), versionId: crypto.randomUUID(), versionNumber: 1 }),
      });

      try {
        await started;
        await pool.query("DELETE FROM projects WHERE id = $1", [temporaryProjectId]);
        releaseCrawl();
        await handle.shutdown();
        expect(deleted.length).toBeGreaterThan(0);
        expect(stored.size).toBe(0);
        expect(new Set(deleted).size).toBe(deleted.length);
        expect(
          (await pool.query("SELECT 1 FROM project_files WHERE project_id = $1", [temporaryProjectId])).rowCount,
        ).toBe(0);
      } finally {
        releaseCrawl();
        await handle.shutdown();
        await pool.query("DELETE FROM projects WHERE id = $1", [temporaryProjectId]);
      }
    },
  );
  // On a Drive project the import wrote each file with replace: an agent's
  // Drive-only file at the same name (one Files never lists) was overwritten.
  test.skipIf(REDIS_URL === undefined)("on a Drive project an import never replaces a Drive-only file", async () => {
    const fake = createFakeProjectDriveAccess({ bootstrapped: true });
    const agentFile = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
    await agentFile.writeFile("drive.test-clone.html", new TextEncoder().encode("agent work"));
    await agentFile.release();
    // The VM's stream fetch: the bytes land at the temp path the command names.
    fake.state.runAsApp = async (command) => {
      const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
      await lease.writeFile(command.args[3] ?? "", new TextEncoder().encode("imported"));
      await lease.release();
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    configureDriveWriteThrough({
      access: fake.access,
      isProjectOnDrive: async (id) => id === projectId,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async () => {},
      proxyOrigin: "https://worker.somic.test",
    });
    const insert = await pool.query<{ id: string }>(
      `INSERT INTO project_url_imports (project_id, source_url, source_domain, status, created_by)
       VALUES ($1, 'https://drive.test/', 'drive.test', 'queued', $2) RETURNING id`,
      [projectId, userId],
    );
    const handle = startCrawlWorker({
      pool,
      redis,
      concurrency: 1,
      crawl: async () => makeStubCrawl("drive.test"),
      pollIntervalMs: 50,
    });
    try {
      await waitFor(async () => {
        const r = await pool.query<{ status: string }>(`SELECT status FROM project_url_imports WHERE id = $1`, [
          insert.rows[0]?.id,
        ]);
        return r.rows[0]?.status === "done" || r.rows[0]?.status === "partial" ? true : null;
      });
    } finally {
      await handle.shutdown();
      configureDriveWriteThrough(null);
    }
    expect(new TextDecoder().decode(fake.fileBytes(projectId, "drive.test-clone.html") ?? new Uint8Array())).toBe(
      "agent work",
    );
    expect(fake.paths(projectId)).toContain("drive.test-clone (1).html");
    const clone = await pool.query<{ name: string }>(
      `SELECT name FROM project_files WHERE project_id = $1 AND metadata->>'source_kind' = 'clone_html'`,
      [projectId],
    );
    expect(clone.rows.map((row) => row.name)).toEqual(["drive.test-clone (1).html"]);
  });

  // A finished import used to wake a sleeping VM for every file it saved.
  test.skipIf(REDIS_URL === undefined)("on a sleeping Drive project an import saves its files owed", async () => {
    const fake = createFakeProjectDriveAccess({ bootstrapped: true });
    fake.state.unavailable = true;
    configureDriveWriteThrough({
      access: fake.access,
      isProjectOnDrive: async (id) => id === projectId,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async () => {},
      proxyOrigin: "https://worker.somic.test",
    });
    const insert = await pool.query<{ id: string }>(
      `INSERT INTO project_url_imports (project_id, source_url, source_domain, status, created_by)
       VALUES ($1, 'https://asleep.test/', 'asleep.test', 'queued', $2) RETURNING id`,
      [projectId, userId],
    );
    const handle = startCrawlWorker({
      pool,
      redis,
      concurrency: 1,
      crawl: async () => makeStubCrawl("asleep.test"),
      pollIntervalMs: 50,
    });
    try {
      await waitFor(async () => {
        const r = await pool.query<{ status: string }>(`SELECT status FROM project_url_imports WHERE id = $1`, [
          insert.rows[0]?.id,
        ]);
        return r.rows[0]?.status === "done" || r.rows[0]?.status === "partial" ? true : null;
      });
    } finally {
      await handle.shutdown();
      configureDriveWriteThrough(null);
    }
    expect(fake.state.openInputs.every((input) => input.ifAwake === true)).toBe(true);
    const files = await pool.query<{ owed: boolean }>(
      `SELECT metadata->>'mirror_not_on_drive_version' = current_version_id::text AS owed
         FROM project_files WHERE project_id = $1 AND metadata->>'import_id' = $2`,
      [projectId, insert.rows[0]?.id],
    );
    expect(files.rows.length).toBeGreaterThan(0);
    expect(files.rows.every((row) => row.owed)).toBe(true);
  });
});
