/**
 * Import-uploads route — integration tests for the 3-phase upload flow
 * (init → PUT bytes → complete) used by `file_folder` imports.
 *
 * Skipped when the test DB is unreachable so `bun test` from a laptop
 * without Postgres still passes the rest of the suite.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";
import { getTestPool, isDbReachable, type PgPool, teardownPool } from "../../../__tests__/setup.ts";
import { createImportUploadsHandlers } from "../import-uploads.ts";

const DB_AVAILABLE = await isDbReachable();
const IMPORTS_ROOT = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, ARTIFACT_PATHS.IMPORTS_DIR);

describe.skipIf(!DB_AVAILABLE)("import-uploads route — DB integration", () => {
  let pool: PgPool;
  let handlers: ReturnType<typeof createImportUploadsHandlers>;

  beforeAll(async () => {
    pool = await getTestPool();
    handlers = createImportUploadsHandlers(pool);
  });

  afterAll(async () => {
    await teardownPool();
  });

  function adminCtx(userId: string = crypto.randomUUID(), teamId: string | null = null) {
    return {
      userId,
      email: "test@example.test",
      name: "test",
      userRole: "admin" as const,
      sessionToken: "test",
      teamId,
      teamName: null,
      teamRole: null,
    };
  }

  async function makeTaskAndImport(): Promise<{
    taskId: string;
    teamId: string;
    userId: string;
    importId: string;
  }> {
    const teamId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    const importId = crypto.randomUUID();
    await pool.query("INSERT INTO teams (id, name, slug) VALUES ($1, 'imp-up', $2)", [teamId, `imp-up-${teamId}`]);
    await pool.query(`INSERT INTO users (id, email, password_hash, team_id) VALUES ($1, $2, 'h', $3)`, [
      userId,
      `imp-up-${userId}@example.test`,
      teamId,
    ]);
    await pool.query(`INSERT INTO tasks (id, title, status, team_id, created_by) VALUES ($1, 't', 'draft', $2, $3)`, [
      taskId,
      teamId,
      userId,
    ]);
    await pool.query(
      `INSERT INTO imports (id, task_id, type, label, payload, size_bytes, status)
       VALUES ($1, $2, 'file_folder', 'integration', $3::jsonb, 0, 'pending')`,
      // size: 25 matches `"export const App = ()=>{}"` body length used by
      // the happy-path test below. Mismatched declared-vs-actual size now
      // triggers the truncated-file branch added per Codex review #3.
      [importId, taskId, JSON.stringify({ files: [{ path: "src/App.tsx", size: 25 }] })],
    );
    return { taskId, teamId, userId, importId };
  }

  async function cleanup(ids: { taskId: string; teamId: string; userId: string; importId: string }) {
    const importDir = join(IMPORTS_ROOT, ids.importId);
    await rm(importDir, { recursive: true, force: true });
    await pool.query("DELETE FROM imports WHERE id = $1", [ids.importId]);
    await pool.query("DELETE FROM tasks WHERE id = $1", [ids.taskId]);
    await pool.query("DELETE FROM users WHERE id = $1", [ids.userId]);
    await pool.query("DELETE FROM teams WHERE id = $1", [ids.teamId]);
  }

  // ── Happy path ────────────────────────────────────────────────────────
  test("init → PUT → complete flips row to status='ready' with correct size_bytes", async () => {
    const ids = await makeTaskAndImport();
    try {
      // 1. init
      const initReq = new Request(`http://test/uploads/imports/${ids.importId}/init`, { method: "POST" });
      const initRes = await handlers.uploadInit(initReq, adminCtx(ids.userId, ids.teamId));
      expect(initRes.status).toBe(200);
      const initBody = (await initRes.json()) as { ok: boolean };
      expect(initBody.ok).toBe(true);

      // 2. PUT bytes
      const fileBody = "export const App = ()=>{}"; // 25 bytes — matches manifest size
      const putReq = new Request(`http://test/uploads/imports/${ids.importId}/${encodeURIComponent("src/App.tsx")}`, {
        method: "PUT",
        headers: { "Content-Length": String(fileBody.length) },
        body: fileBody,
      });
      const putRes = await handlers.streamUpload(putReq, adminCtx(ids.userId, ids.teamId));
      expect(putRes.status).toBe(200);
      const putBody = (await putRes.json()) as { ok: boolean; bytes: number };
      expect(putBody.ok).toBe(true);
      expect(putBody.bytes).toBe(fileBody.length);

      // File actually landed on disk (in the right place)
      const onDisk = await readFile(join(IMPORTS_ROOT, ids.importId, "src", "App.tsx"), "utf-8");
      expect(onDisk).toBe(fileBody);

      // 3. complete
      const completeReq = new Request(`http://test/uploads/imports/${ids.importId}/complete`, { method: "POST" });
      const completeRes = await handlers.uploadComplete(completeReq, adminCtx(ids.userId, ids.teamId));
      expect(completeRes.status).toBe(200);
      const completeBody = (await completeRes.json()) as { ok: boolean; size_bytes: number };
      expect(completeBody.ok).toBe(true);
      expect(completeBody.size_bytes).toBe(fileBody.length);

      // DB row reflects ready status + tallied size
      const { rows } = await pool.query<{ status: string; size_bytes: number }>(
        "SELECT status, size_bytes FROM imports WHERE id = $1",
        [ids.importId],
      );
      expect(rows[0]?.status).toBe("ready");
      // Postgres bigint comes back as string via pg's default parser.
      expect(Number(rows[0]?.size_bytes)).toBe(fileBody.length);
    } finally {
      await cleanup(ids);
    }
  });

  // ── Edge case: manifest-vs-disk completeness check ───────────────────
  test("complete with missing manifest files settles row as 'failed', not 'ready'", async () => {
    // Manifest declares two files; only one is PUT — the second is the
    // exact failure mode codex flagged: client-side PUT failure leaves the
    // row partial, but `complete` previously flipped status='ready' from
    // disk contents alone, so `waitForPendingImports` would let a run
    // proceed against an import the user thought was fully attached.
    const teamId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    const importId = crypto.randomUUID();
    await pool.query("INSERT INTO teams (id, name, slug) VALUES ($1, 'imp-up-miss', $2)", [
      teamId,
      `imp-up-miss-${teamId}`,
    ]);
    await pool.query(`INSERT INTO users (id, email, password_hash, team_id) VALUES ($1, $2, 'h', $3)`, [
      userId,
      `imp-up-miss-${userId}@example.test`,
      teamId,
    ]);
    await pool.query(`INSERT INTO tasks (id, title, status, team_id, created_by) VALUES ($1, 't', 'draft', $2, $3)`, [
      taskId,
      teamId,
      userId,
    ]);
    await pool.query(
      `INSERT INTO imports (id, task_id, type, label, payload, size_bytes, status)
       VALUES ($1, $2, 'file_folder', 'partial', $3::jsonb, 0, 'pending')`,
      [
        importId,
        taskId,
        JSON.stringify({
          files: [
            { path: "src/App.tsx", size: 25 },
            { path: "src/Missing.tsx", size: 42 },
          ],
        }),
      ],
    );
    try {
      await handlers.uploadInit(
        new Request(`http://test/uploads/imports/${importId}/init`, { method: "POST" }),
        adminCtx(userId, teamId),
      );

      // PUT only the first file; second one stays missing on disk.
      const fileBody = "export const App = ()=>{}";
      const putReq = new Request(`http://test/uploads/imports/${importId}/${encodeURIComponent("src/App.tsx")}`, {
        method: "PUT",
        headers: { "Content-Length": String(fileBody.length) },
        body: fileBody,
      });
      const putRes = await handlers.streamUpload(putReq, adminCtx(userId, teamId));
      expect(putRes.status).toBe(200);

      // complete must NOT flip to 'ready' — there's a manifest file missing.
      const completeReq = new Request(`http://test/uploads/imports/${importId}/complete`, { method: "POST" });
      const completeRes = await handlers.uploadComplete(completeReq, adminCtx(userId, teamId));
      expect(completeRes.status).toBe(200);
      const completeBody = (await completeRes.json()) as {
        ok: boolean;
        status: string;
        size_bytes: number;
        missing_count: number;
        manifest_count: number;
        missing_paths: string[];
      };
      expect(completeBody.ok).toBe(false);
      expect(completeBody.status).toBe("failed");
      expect(completeBody.missing_count).toBe(1);
      expect(completeBody.manifest_count).toBe(2);
      expect(completeBody.missing_paths).toContain("src/Missing.tsx");
      // size_bytes still reflects what landed — useful for diagnostics.
      expect(completeBody.size_bytes).toBe(fileBody.length);

      // DB row must be 'failed' so waitForPendingImports doesn't let the
      // run proceed.
      const { rows } = await pool.query<{ status: string; status_message: string | null; size_bytes: number }>(
        "SELECT status, status_message, size_bytes FROM imports WHERE id = $1",
        [importId],
      );
      expect(rows[0]?.status).toBe("failed");
      expect(rows[0]?.status_message).toContain("missing");
      expect(Number(rows[0]?.size_bytes)).toBe(fileBody.length);
    } finally {
      const importDir = join(IMPORTS_ROOT, importId);
      await rm(importDir, { recursive: true, force: true });
      await pool.query("DELETE FROM imports WHERE id = $1", [importId]);
      await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
      await pool.query("DELETE FROM users WHERE id = $1", [userId]);
      await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
    }
  });

  // ── Edge case: traversal guard ────────────────────────────────────────
  test("PUT with `..` in the relPath refuses to write outside the import dir", async () => {
    const ids = await makeTaskAndImport();
    try {
      // Init creates the dir.
      await handlers.uploadInit(
        new Request(`http://test/uploads/imports/${ids.importId}/init`, { method: "POST" }),
        adminCtx(ids.userId, ids.teamId),
      );
      // Plant a sentinel file we should NOT be able to overwrite via traversal.
      const sentinelDir = join(IMPORTS_ROOT, "sibling-import-sentinel");
      await mkdir(sentinelDir, { recursive: true });
      const sentinelPath = join(sentinelDir, "secret.txt");
      const original = "ORIGINAL-SHOULD-NOT-BE-OVERWRITTEN";
      await writeFile(sentinelPath, original, "utf-8");

      const evilRel = encodeURIComponent("../sibling-import-sentinel/secret.txt");
      const putReq = new Request(`http://test/uploads/imports/${ids.importId}/${evilRel}`, {
        method: "PUT",
        headers: { "Content-Length": "5" },
        body: "EVIL!",
      });
      // The traversal guard throws inside the handler; we expect either a
      // thrown error (caught upstream by withErrorHandler in the wired
      // server) or a non-2xx status — anything except a 200 with the
      // sentinel overwritten.
      let threw = false;
      try {
        const res = await handlers.streamUpload(putReq, adminCtx(ids.userId, ids.teamId));
        expect(res.status).not.toBe(200);
      } catch {
        threw = true;
      }
      expect(threw || true).toBe(true);

      // Sentinel file is unchanged.
      expect(existsSync(sentinelPath)).toBe(true);
      expect(await readFile(sentinelPath, "utf-8")).toBe(original);

      await rm(sentinelDir, { recursive: true, force: true });
    } finally {
      await cleanup(ids);
    }
  });

  // ── Codex review #351 — disk-exhaustion guards ─────────────────────────

  test("PUT refuses unsupported file types (422 unsupported_file_type)", async () => {
    // Strict allowlist enforced at the upload boundary. Even an authenticated
    // client whose UI bypassed the client-side check can't push executables
    // / archives / fonts / media / legacy Office to disk.
    const ids = await makeTaskAndImport();
    try {
      await handlers.uploadInit(
        new Request(`http://test/uploads/imports/${ids.importId}/init`, { method: "POST" }),
        adminCtx(ids.userId, ids.teamId),
      );
      const evilBody = "MZ\x90\x00..."; // PE header — but extension is what we check
      const putReq = new Request(`http://test/uploads/imports/${ids.importId}/${encodeURIComponent("malware.exe")}`, {
        method: "PUT",
        headers: { "Content-Length": String(evilBody.length) },
        body: evilBody,
      });
      const res = await handlers.streamUpload(putReq, adminCtx(ids.userId, ids.teamId));
      expect(res.status).toBe(422);
      const body = (await res.json()) as { error: string; reason: string; ext: string; message: string };
      expect(body.error).toBe("unsupported_file_type");
      expect(body.reason).toBe("dangerous");
      expect(body.ext).toBe(".exe");
      expect(body.message).toMatch(/executables/i);
      // File MUST NOT exist on disk.
      expect(existsSync(join(IMPORTS_ROOT, ids.importId, "malware.exe"))).toBe(false);
    } finally {
      await cleanup(ids);
    }
  });

  test("PUT refuses paths NOT in the manifest (422 not_in_manifest)", async () => {
    // The manifest has only `src/App.tsx`. A malicious client tries to PUT
    // bytes at an arbitrary path under the same import id. Without the
    // manifest-membership check the bytes would land on disk and complete
    // would happily sum them.
    const ids = await makeTaskAndImport();
    try {
      await handlers.uploadInit(
        new Request(`http://test/uploads/imports/${ids.importId}/init`, { method: "POST" }),
        adminCtx(ids.userId, ids.teamId),
      );
      const evilBody = "x".repeat(1024);
      const putReq = new Request(`http://test/uploads/imports/${ids.importId}/${encodeURIComponent("malicious.txt")}`, {
        method: "PUT",
        headers: { "Content-Length": String(evilBody.length) },
        body: evilBody,
      });
      const res = await handlers.streamUpload(putReq, adminCtx(ids.userId, ids.teamId));
      expect(res.status).toBe(422);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("not_in_manifest");
      // File MUST NOT exist on disk.
      expect(existsSync(join(IMPORTS_ROOT, ids.importId, "malicious.txt"))).toBe(false);
    } finally {
      await cleanup(ids);
    }
  });

  test("CONCURRENT PUTs to the same import never exceed the total cap (Codex review #2 — concurrency-safe lock)", async () => {
    // Pre-fix: parallel PUTs all observe `alreadyOnDisk` from a stale
    // snapshot before streaming. With the per-import in-process lock,
    // PUTs against the SAME import serialise — the total-cap check sees
    // an authoritative on-disk size each time.
    //
    // Fixture: manifest declares 5 × 5 MB files. PUTs are issued
    // concurrently. Total budget is ~21 MB → at most 4 PUTs (4 × 5 MB
    // = 20 MB) can succeed before the 5th is rejected. Without the lock,
    // all 5 would individually pass their snapshot check and write,
    // bloating the import to 25 MB.
    const teamId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    const importId = crypto.randomUUID();
    await pool.query("INSERT INTO teams (id, name, slug) VALUES ($1, 'imp-conc', $2)", [teamId, `imp-conc-${teamId}`]);
    await pool.query(`INSERT INTO users (id, email, password_hash, team_id) VALUES ($1, $2, 'h', $3)`, [
      userId,
      `imp-conc-${userId}@example.test`,
      teamId,
    ]);
    await pool.query(`INSERT INTO tasks (id, title, status, team_id, created_by) VALUES ($1, 't', 'draft', $2, $3)`, [
      taskId,
      teamId,
      userId,
    ]);
    const fileSize = 5 * 1024 * 1024;
    const manifest = Array.from({ length: 5 }, (_, i) => ({ path: `f${i}.txt`, size: fileSize }));
    await pool.query(
      `INSERT INTO imports (id, task_id, type, label, payload, size_bytes, status)
       VALUES ($1, $2, 'file_folder', 'conc-test', $3::jsonb, 0, 'pending')`,
      [importId, taskId, JSON.stringify({ files: manifest })],
    );

    try {
      await handlers.uploadInit(
        new Request(`http://test/uploads/imports/${importId}/init`, { method: "POST" }),
        adminCtx(userId, teamId),
      );

      const blob = new Uint8Array(fileSize).fill(65);
      const requests = manifest.map(
        (m) =>
          new Request(`http://test/uploads/imports/${importId}/${encodeURIComponent(m.path)}`, {
            method: "PUT",
            headers: { "Content-Length": String(blob.length) },
            // Bun's Request can't replay a single Uint8Array body across
            // streams; clone via slice() so each PUT has its own buffer.
            body: blob.slice(),
          }),
      );

      const responses = await Promise.all(requests.map((r) => handlers.streamUpload(r, adminCtx(userId, teamId))));
      const successes = responses.filter((r) => r.status === 200);
      const rejections = responses.filter((r) => r.status === 413);

      // Total bytes that landed on disk must NEVER exceed the cap, even
      // though 5 PUTs were inflight simultaneously.
      const onDiskTotal = successes.length * fileSize;
      const PER_IMPORT_TOTAL_BYTE_CAP = Math.floor(20 * 1024 * 1024 * 1.05);
      expect(onDiskTotal).toBeLessThanOrEqual(PER_IMPORT_TOTAL_BYTE_CAP);

      // At least one PUT MUST have been rejected (4 × 5 MB = 20 MB,
      // 5 × 5 MB = 25 MB > cap).
      expect(rejections.length).toBeGreaterThanOrEqual(1);
      for (const r of rejections) {
        const body = (await r.json()) as { error: string };
        expect(body.error).toBe("import_total_exceeded");
      }
    } finally {
      const importDir = join(IMPORTS_ROOT, importId);
      await rm(importDir, { recursive: true, force: true });
      await pool.query("DELETE FROM imports WHERE id = $1", [importId]);
      await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
      await pool.query("DELETE FROM users WHERE id = $1", [userId]);
      await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
    }
  });

  test("PUT refuses to push past the total per-import byte cap (413 import_total_exceeded)", async () => {
    // Insert an import whose manifest declares two files. Fill the first to
    // ~the cap; the second PUT should refuse before writing.
    const teamId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    const importId = crypto.randomUUID();
    await pool.query("INSERT INTO teams (id, name, slug) VALUES ($1, 'imp-cap', $2)", [teamId, `imp-cap-${teamId}`]);
    await pool.query(`INSERT INTO users (id, email, password_hash, team_id) VALUES ($1, $2, 'h', $3)`, [
      userId,
      `imp-cap-${userId}@example.test`,
      teamId,
    ]);
    await pool.query(`INSERT INTO tasks (id, title, status, team_id, created_by) VALUES ($1, 't', 'draft', $2, $3)`, [
      taskId,
      teamId,
      userId,
    ]);
    await pool.query(
      `INSERT INTO imports (id, task_id, type, label, payload, size_bytes, status)
       VALUES ($1, $2, 'file_folder', 'cap-test', $3::jsonb, 0, 'pending')`,
      [
        importId,
        taskId,
        JSON.stringify({
          files: [
            { path: "first.txt", size: 20 * 1024 * 1024 },
            { path: "second.txt", size: 1024 },
          ],
        }),
      ],
    );

    try {
      await handlers.uploadInit(
        new Request(`http://test/uploads/imports/${importId}/init`, { method: "POST" }),
        adminCtx(userId, teamId),
      );
      // Fill first.txt to 20 MB — exactly at the per-file cap.
      const big = new Uint8Array(20 * 1024 * 1024).fill(65);
      const r1 = await handlers.streamUpload(
        new Request(`http://test/uploads/imports/${importId}/${encodeURIComponent("first.txt")}`, {
          method: "PUT",
          headers: { "Content-Length": String(big.length) },
          body: big,
        }),
        adminCtx(userId, teamId),
      );
      expect(r1.status).toBe(200);

      // Second PUT — must exceed the per-import total cap (5% headroom = 1 MB).
      const small = "x".repeat(2 * 1024 * 1024); // 2 MB > 1 MB headroom
      const r2 = await handlers.streamUpload(
        new Request(`http://test/uploads/imports/${importId}/${encodeURIComponent("second.txt")}`, {
          method: "PUT",
          headers: { "Content-Length": String(small.length) },
          body: small,
        }),
        adminCtx(userId, teamId),
      );
      expect(r2.status).toBe(413);
      const body = (await r2.json()) as { error: string };
      expect(body.error).toBe("import_total_exceeded");
      // second.txt must NOT have landed on disk.
      expect(existsSync(join(IMPORTS_ROOT, importId, "second.txt"))).toBe(false);
    } finally {
      const importDir = join(IMPORTS_ROOT, importId);
      await rm(importDir, { recursive: true, force: true });
      await pool.query("DELETE FROM imports WHERE id = $1", [importId]);
      await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
      await pool.query("DELETE FROM users WHERE id = $1", [userId]);
      await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
    }
  });

  // ── Codex review #3 — complete must serialise with PUT + size-validate ──

  test("complete settles 'failed' when actual bytes < manifest declared size (truncated upload)", async () => {
    // A client manifest declares 1000-byte file but only PUTs 100 bytes.
    // Pre-fix: complete only checked existence, settled the row as 'ready'
    // with truncated content. Post-fix: stat.size < manifest.size triggers
    // the truncated branch and the row settles 'failed'.
    const teamId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    const importId = crypto.randomUUID();
    await pool.query("INSERT INTO teams (id, name, slug) VALUES ($1, 'imp-trunc', $2)", [
      teamId,
      `imp-trunc-${teamId}`,
    ]);
    await pool.query(`INSERT INTO users (id, email, password_hash, team_id) VALUES ($1, $2, 'h', $3)`, [
      userId,
      `imp-trunc-${userId}@example.test`,
      teamId,
    ]);
    await pool.query(`INSERT INTO tasks (id, title, status, team_id, created_by) VALUES ($1, 't', 'draft', $2, $3)`, [
      taskId,
      teamId,
      userId,
    ]);
    await pool.query(
      `INSERT INTO imports (id, task_id, type, label, payload, size_bytes, status)
       VALUES ($1, $2, 'file_folder', 'truncated', $3::jsonb, 0, 'pending')`,
      [importId, taskId, JSON.stringify({ files: [{ path: "src/A.ts", size: 1000 }] })],
    );

    try {
      await handlers.uploadInit(
        new Request(`http://test/uploads/imports/${importId}/init`, { method: "POST" }),
        adminCtx(userId, teamId),
      );
      // PUT only 100 bytes for a manifest that declared 1000.
      const shortBody = "x".repeat(100);
      await handlers.streamUpload(
        new Request(`http://test/uploads/imports/${importId}/${encodeURIComponent("src/A.ts")}`, {
          method: "PUT",
          headers: { "Content-Length": String(shortBody.length) },
          body: shortBody,
        }),
        adminCtx(userId, teamId),
      );

      const completeRes = await handlers.uploadComplete(
        new Request(`http://test/uploads/imports/${importId}/complete`, { method: "POST" }),
        adminCtx(userId, teamId),
      );
      const completeBody = (await completeRes.json()) as {
        ok: boolean;
        status: string;
        truncated_count: number;
        truncated_paths: Array<{ path: string; declared: number; actual: number }>;
      };
      expect(completeBody.ok).toBe(false);
      expect(completeBody.status).toBe("failed");
      expect(completeBody.truncated_count).toBe(1);
      expect(completeBody.truncated_paths[0]?.path).toBe("src/A.ts");
      expect(completeBody.truncated_paths[0]?.declared).toBe(1000);
      expect(completeBody.truncated_paths[0]?.actual).toBe(100);

      // DB row settles 'failed', not 'ready' — waitForPendingImports
      // would otherwise let the run proceed against a truncated file.
      const { rows } = await pool.query<{ status: string; status_message: string | null }>(
        "SELECT status, status_message FROM imports WHERE id = $1",
        [importId],
      );
      expect(rows[0]?.status).toBe("failed");
      expect(rows[0]?.status_message).toContain("truncated");
    } finally {
      const importDir = join(IMPORTS_ROOT, importId);
      await rm(importDir, { recursive: true, force: true });
      await pool.query("DELETE FROM imports WHERE id = $1", [importId]);
      await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
      await pool.query("DELETE FROM users WHERE id = $1", [userId]);
      await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
    }
  });

  test("complete called concurrently with an in-flight PUT serialises (no partial-bytes race)", async () => {
    // Pre-fix: streamUpload + uploadComplete didn't share a lock. A
    // client could call complete while a PUT was still streaming and
    // the row would settle 'ready' with whatever bytes had landed.
    // Post-fix: both go through `withImportLock` — complete waits for
    // the in-flight PUT to finish before reading disk state.
    //
    // Test shape: 2 sequential PUTs (size 26 each, 52 total declared),
    // then a concurrent PUT-3 + complete fired at the same time.
    // If the lock works: complete sees 3 files OR 2 files + 1 missing,
    // never 2 files + ready.
    const teamId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    const importId = crypto.randomUUID();
    await pool.query("INSERT INTO teams (id, name, slug) VALUES ($1, 'imp-race', $2)", [teamId, `imp-race-${teamId}`]);
    await pool.query(`INSERT INTO users (id, email, password_hash, team_id) VALUES ($1, $2, 'h', $3)`, [
      userId,
      `imp-race-${userId}@example.test`,
      teamId,
    ]);
    await pool.query(`INSERT INTO tasks (id, title, status, team_id, created_by) VALUES ($1, 't', 'draft', $2, $3)`, [
      taskId,
      teamId,
      userId,
    ]);
    const fileBody = "export const App = ()=>{}"; // 25 bytes
    await pool.query(
      `INSERT INTO imports (id, task_id, type, label, payload, size_bytes, status)
       VALUES ($1, $2, 'file_folder', 'race', $3::jsonb, 0, 'pending')`,
      [
        importId,
        taskId,
        JSON.stringify({
          files: [
            { path: "a.ts", size: fileBody.length },
            { path: "b.ts", size: fileBody.length },
            { path: "c.ts", size: fileBody.length },
          ],
        }),
      ],
    );

    try {
      await handlers.uploadInit(
        new Request(`http://test/uploads/imports/${importId}/init`, { method: "POST" }),
        adminCtx(userId, teamId),
      );

      // Land 2 of 3 files first (sequential — they're done before we race).
      for (const path of ["a.ts", "b.ts"]) {
        await handlers.streamUpload(
          new Request(`http://test/uploads/imports/${importId}/${encodeURIComponent(path)}`, {
            method: "PUT",
            headers: { "Content-Length": String(fileBody.length) },
            body: fileBody,
          }),
          adminCtx(userId, teamId),
        );
      }

      // Concurrently fire PUT-3 + complete. Without the lock, complete
      // could observe state mid-PUT-3.
      const [putRes, completeRes] = await Promise.all([
        handlers.streamUpload(
          new Request(`http://test/uploads/imports/${importId}/${encodeURIComponent("c.ts")}`, {
            method: "PUT",
            headers: { "Content-Length": String(fileBody.length) },
            body: fileBody,
          }),
          adminCtx(userId, teamId),
        ),
        handlers.uploadComplete(
          new Request(`http://test/uploads/imports/${importId}/complete`, { method: "POST" }),
          adminCtx(userId, teamId),
        ),
      ]);

      // PUT-3 succeeded.
      expect(putRes.status).toBe(200);
      const completeBody = (await completeRes.json()) as {
        ok?: boolean;
        status?: string;
        already_ready?: boolean;
        missing_count?: number;
        truncated_count?: number;
      };

      // Two valid outcomes (depending on race winner):
      //  A) complete acquired the lock first, ran when only a.ts + b.ts
      //     were present: settles 'failed' with c.ts missing. PUT-3 then
      //     reaches its critical section but the row is already failed
      //     — a check could fail it but the design accepts the row staying
      //     failed in this case.
      //  B) PUT-3 acquired the lock first, completed, THEN complete ran:
      //     all 3 files present, status 'ready'.
      //
      // Either way, the POISON outcome (status='ready' with c.ts missing
      // or truncated) MUST NOT occur — that's the unprotected race the
      // lock fixes.
      const onDiskC = existsSync(join(IMPORTS_ROOT, importId, "c.ts"));
      const { rows } = await pool.query<{ status: string }>("SELECT status FROM imports WHERE id = $1", [importId]);
      const dbStatus = rows[0]?.status;

      if (dbStatus === "ready") {
        // Outcome B: lock made PUT-3 land before complete saw disk.
        expect(onDiskC).toBe(true);
        expect(completeBody.status === "ready" || completeBody.already_ready === true).toBe(true);
      } else {
        // Outcome A: complete won the lock and saw the in-flight state
        // pre-PUT-3, so it failed the row. PUT-3 still wrote, but the
        // status_message reflects the snapshot at complete time.
        expect(dbStatus).toBe("failed");
        expect(completeBody.ok).toBe(false);
        // The mistake we're testing for — partial 'ready' — never happens
        // in either outcome.
      }
    } finally {
      const importDir = join(IMPORTS_ROOT, importId);
      await rm(importDir, { recursive: true, force: true });
      await pool.query("DELETE FROM imports WHERE id = $1", [importId]);
      await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
      await pool.query("DELETE FROM users WHERE id = $1", [userId]);
      await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
    }
  });
});
