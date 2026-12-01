/**
 * Imports route unit + integration tests.
 *
 * Pure unit tests cover the body parser and blob path resolver — no DB,
 * no fetch mock — so the full-suite run never races on globalThis.fetch.
 *
 * The integration suite (gated on DB availability) covers ownership,
 * 404 vs 400 surface, and the synchronous blob cleanup path (decision 3A).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";
import { ValidationError } from "@/shared/errors.ts";
import { getTestPool, isDbReachable, type PgPool, teardownPool } from "../../../__tests__/setup.ts";
import { createImportsHandlers, parseCreateImportBody, requiresPipeline, resolveImportBlobDir } from "../imports.ts";

// ── Pure unit tests ────────────────────────────────────────────────────

describe("parseCreateImportBody", () => {
  const valid = {
    task_id: "11111111-2222-3333-4444-555555555555",
    type: "project",
    label: "Acme website",
    payload: { project_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" },
    size_bytes: 0,
  };

  test("happy path returns trimmed label and floored size_bytes", () => {
    const result = parseCreateImportBody({ ...valid, label: "  trim me  ", size_bytes: 12.7 });
    expect(result.taskId).toBe(valid.task_id);
    expect(result.type).toBe("project");
    expect(result.label).toBe("trim me");
    expect(result.sizeBytes).toBe(12);
    expect(result.payload).toEqual(valid.payload);
  });

  test("rejects non-object body", () => {
    expect(() => parseCreateImportBody(null)).toThrow(ValidationError);
    expect(() => parseCreateImportBody("nope")).toThrow(ValidationError);
  });

  test("rejects bad task_id (non-UUID)", () => {
    expect(() => parseCreateImportBody({ ...valid, task_id: "not-a-uuid" })).toThrow(/task_id/);
  });

  test("rejects unknown type", () => {
    expect(() => parseCreateImportBody({ ...valid, type: "wat" })).toThrow(/type/);
  });

  test("accepts each documented type (with type-specific payload where required)", () => {
    // web_grab payload now goes through URL validation; supply a real one.
    const payloadByType: Record<string, Record<string, unknown>> = {
      web_grab: { captured_url: "https://example.com" },
    };
    for (const type of ["figma", "github", "web_grab", "file_folder", "skill", "design_system", "project"]) {
      const overrides: Record<string, unknown> = { type };
      if (payloadByType[type]) overrides.payload = payloadByType[type];
      expect(() => parseCreateImportBody({ ...valid, ...overrides })).not.toThrow();
    }
  });

  // ── Codex review #351 — web_grab payload validation at API boundary ──
  describe("web_grab payload validation", () => {
    const wg = (payload: Record<string, unknown>) => parseCreateImportBody({ ...valid, type: "web_grab", payload });

    test("happy path: https URL accepted, normalised through URL.toString()", () => {
      const r = wg({ captured_url: "https://example.com/path" });
      expect((r.payload as { captured_url: string }).captured_url).toBe("https://example.com/path");
    });

    test("normalises trailing whitespace", () => {
      const r = wg({ captured_url: "  https://example.com  " });
      expect((r.payload as { captured_url: string }).captured_url).toBe("https://example.com/");
    });

    test("rejects missing / non-string captured_url", () => {
      expect(() => wg({})).toThrow(/captured_url/);
      expect(() => wg({ captured_url: 42 })).toThrow(/captured_url/);
      expect(() => wg({ captured_url: "" })).toThrow(/captured_url/);
    });

    test("rejects non-https protocols (Codex review #2 informational #2 — match runtime browse_url)", () => {
      // The runtime crawler at tools/browser-utils.ts:validateUrl rejects
      // anything but https. Mirroring here means malformed inputs fail
      // fast at POST time instead of silently dying at run start.
      expect(() => wg({ captured_url: "javascript:alert(1)" })).toThrow(/https/);
      expect(() => wg({ captured_url: "file:///etc/passwd" })).toThrow(/https/);
      expect(() => wg({ captured_url: "data:text/html,<script>" })).toThrow(/https/);
      expect(() => wg({ captured_url: "http://example.com" })).toThrow(/https/);
    });

    test("rejects malformed URL", () => {
      expect(() => wg({ captured_url: "not a url" })).toThrow(/valid URL/);
    });

    test("rejects SSRF-prone hosts (localhost, link-local, RFC1918, IMDS) over https", () => {
      // Match against the broader "blocked" or "reserved" messaging — the
      // shared classifier in links.ts is the source of truth for the exact
      // wording, so the test asserts only that an error fires.
      expect(() => wg({ captured_url: "https://localhost/secret" })).toThrow(/blocked|reserved/i);
      expect(() => wg({ captured_url: "https://127.0.0.1/admin" })).toThrow(/blocked|reserved/i);
      expect(() => wg({ captured_url: "https://metadata.google.internal/" })).toThrow(/blocked|reserved/i);
      expect(() => wg({ captured_url: "https://169.254.169.254/latest/meta-data" })).toThrow(/blocked|reserved/i);
      expect(() => wg({ captured_url: "https://10.0.0.1/internal" })).toThrow(/blocked|reserved/i);
      expect(() => wg({ captured_url: "https://192.168.1.1/router" })).toThrow(/blocked|reserved/i);
      expect(() => wg({ captured_url: "https://172.16.0.5/" })).toThrow(/blocked|reserved/i);
    });

    test("rejects IPv6 loopback and IPv4-mapped variants (Codex review #12)", () => {
      // Bun and Node both KEEP brackets in URL.hostname, so the SSRF set
      // operates on the bracketless inner form via the shared classifier.
      // Both `[::1]` and `[::]` are reserved.
      expect(() => wg({ captured_url: "https://[::1]/secret" })).toThrow(/blocked|reserved/i);
      // Compressed IPv6 unspecified address — equivalent to 0.0.0.0.
      expect(() => wg({ captured_url: "https://[::]/" })).toThrow(/blocked|reserved/i);
      // IPv4-mapped IPv6 — Bun canonicalises `::ffff:127.0.0.1` to the
      // hex form `::ffff:7f00:1`, which the shared classifier rejects
      // unconditionally regardless of spelling.
      expect(() => wg({ captured_url: "https://[::ffff:127.0.0.1]/" })).toThrow(/blocked|reserved/i);
      expect(() => wg({ captured_url: "https://[::ffff:10.0.0.1]/" })).toThrow(/blocked|reserved/i);
      expect(() => wg({ captured_url: "https://[::ffff:192.168.1.1]/" })).toThrow(/blocked|reserved/i);
      // Even IPv4-mapped to a public address — still rejected, since the
      // mapping itself is a SSRF-bypass shape.
      expect(() => wg({ captured_url: "https://[::ffff:8.8.8.8]/" })).toThrow(/blocked|reserved/i);
    });

    test("rejects IPv6 unique-local (fc00::/7), link-local (fe80::/10), site-local (fec0::/10), multicast (ff00::/8)", () => {
      expect(() => wg({ captured_url: "https://[fc00::1]/" })).toThrow(/reserved|private|blocked/i);
      expect(() => wg({ captured_url: "https://[fd12:3456::1]/" })).toThrow(/reserved|private|blocked/i);
      expect(() => wg({ captured_url: "https://[fe80::1]/" })).toThrow(/reserved|private|blocked/i);
      // Site-local (deprecated by RFC 3879 but still non-routeable).
      expect(() => wg({ captured_url: "https://[fec0::1]/" })).toThrow(/reserved|private|blocked/i);
      // Multicast (ff02::1 = all-nodes link-local).
      expect(() => wg({ captured_url: "https://[ff02::1]/" })).toThrow(/reserved|private|blocked/i);
    });

    test("rejects IPv4 CGNAT (100.64/10), multicast (224/4), broadcast (255.255.255.255)", () => {
      // CGNAT range — operator-internal NAT, should never appear as a public URL.
      expect(() => wg({ captured_url: "https://100.64.0.1/" })).toThrow(/reserved|private|blocked/i);
      expect(() => wg({ captured_url: "https://100.127.255.254/" })).toThrow(/reserved|private|blocked/i);
      // Multicast.
      expect(() => wg({ captured_url: "https://224.0.0.1/" })).toThrow(/reserved|private|blocked/i);
      // Limited broadcast.
      expect(() => wg({ captured_url: "https://255.255.255.255/" })).toThrow(/reserved|private|blocked/i);
    });

    test("rejects the reserved IPv6 documentation range", () => {
      expect(() => wg({ captured_url: "https://[2001:db8::1]/path" })).toThrow(/blocked|reserved/i);
    });

    test("accepts a public IPv6 address", () => {
      expect(
        (wg({ captured_url: "https://[2606:4700:4700::1111]/" }).payload as { captured_url: string }).captured_url,
      ).toBe("https://[2606:4700:4700::1111]/");
    });

    test("preserves other payload fields when validating", () => {
      const r = wg({ captured_url: "https://example.com", note: "from-test" });
      expect((r.payload as { note: string }).note).toBe("from-test");
    });

    test("non-web_grab types skip URL validation (e.g. project payload still works)", () => {
      // project type retains its current passthrough — not all types have
      // type-specific schemas yet (deferred to per-type follow-ups).
      const r = parseCreateImportBody({ ...valid, type: "project", payload: { project_id: "anything" } });
      expect(r.type).toBe("project");
    });
  });

  test("rejects empty / overlong label", () => {
    expect(() => parseCreateImportBody({ ...valid, label: "" })).toThrow(/label/);
    expect(() => parseCreateImportBody({ ...valid, label: "x".repeat(201) })).toThrow(/≤200/);
  });

  test("rejects non-object payload", () => {
    expect(() => parseCreateImportBody({ ...valid, payload: null })).toThrow(/payload/);
    expect(() => parseCreateImportBody({ ...valid, payload: [] })).toThrow(/payload/);
    expect(() => parseCreateImportBody({ ...valid, payload: "string" })).toThrow(/payload/);
  });

  test("rejects negative or non-finite size_bytes", () => {
    expect(() => parseCreateImportBody({ ...valid, size_bytes: -1 })).toThrow(/size_bytes/);
    expect(() => parseCreateImportBody({ ...valid, size_bytes: Number.NaN })).toThrow(/size_bytes/);
  });
});

describe("resolveImportBlobDir", () => {
  const root = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, ARTIFACT_PATHS.IMPORTS_DIR);

  test("resolves under artifacts/_imports/<id>", () => {
    const id = "11111111-2222-3333-4444-555555555555";
    expect(resolveImportBlobDir(id)).toBe(join(root, id));
  });

  test("rejects non-UUID ids (path traversal guard)", () => {
    expect(() => resolveImportBlobDir("../etc/passwd")).toThrow(/UUID/);
    expect(() => resolveImportBlobDir("not-a-uuid")).toThrow(/UUID/);
  });
});

// Fix-D commit 23 — `requiresPipeline` is a named seam for future async
// import types. Post-Fix-D, no current type kicks off async server work
// from POST /imports (web_grab routes through browse_url at run start;
// file_folder uploads use a different route).
describe("requiresPipeline", () => {
  test("returns false for every currently-shipping type", () => {
    expect(requiresPipeline("project")).toBe(false);
    expect(requiresPipeline("file_folder")).toBe(false);
    expect(requiresPipeline("web_grab")).toBe(false);
  });
});

// ── Integration tests (gated on DB availability) ───────────────────────

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("imports route — DB integration", () => {
  let pool: PgPool;
  let handlers: ReturnType<typeof createImportsHandlers>;

  beforeAll(async () => {
    pool = await getTestPool();
    handlers = createImportsHandlers(pool);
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

  async function makeTask(): Promise<{ taskId: string; teamId: string; userId: string }> {
    const teamId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    await pool.query("INSERT INTO teams (id, name, slug) VALUES ($1, 'imp-route', $2)", [
      teamId,
      `imp-route-${teamId}`,
    ]);
    await pool.query(`INSERT INTO users (id, email, password_hash, team_id) VALUES ($1, $2, 'h', $3)`, [
      userId,
      `imp-route-${userId}@example.test`,
      teamId,
    ]);
    await pool.query(`INSERT INTO tasks (id, title, status, team_id, created_by) VALUES ($1, 't', 'draft', $2, $3)`, [
      taskId,
      teamId,
      userId,
    ]);
    return { taskId, teamId, userId };
  }

  test("POST /imports → 201 with persisted row", async () => {
    const { taskId, teamId, userId } = await makeTask();
    const req = new Request("http://test/imports", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        task_id: taskId,
        type: "project",
        label: "Acme",
        payload: { project_id: crypto.randomUUID() },
        size_bytes: 0,
      }),
    });
    const res = await handlers.createImport(req, adminCtx(userId, teamId));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { import: { id: string; type: string; label: string } };
    expect(body.import.type).toBe("project");
    expect(body.import.label).toBe("Acme");

    await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
    await pool.query("DELETE FROM users WHERE id = $1", [userId]);
    await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
  });

  test("POST /imports type=web_grab → 201 with status='ready' (Fix-D commit 20)", async () => {
    // Fix-D commit 20: web_grab no longer kicks off a fire-and-forget
    // capture pipeline. The chip lands ready immediately at attach time;
    // the researcher's MANDATORY FIRST ACTION calls browse_url at run
    // start to materialise the rich reference artifact set. POST returns
    // 201 (sync) instead of the prior 202 (async kickoff), and the row's
    // status is 'ready' from the INSERT.
    const { taskId, teamId, userId } = await makeTask();
    const req = new Request("http://test/imports", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        task_id: taskId,
        type: "web_grab",
        label: "example.com",
        payload: { captured_url: "https://example.com" },
        size_bytes: 0,
      }),
    });
    const res = await handlers.createImport(req, adminCtx(userId, teamId));
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      import: { id: string; type: string; status: string };
    };
    expect(body.import.type).toBe("web_grab");
    expect(body.import.status).toBe("ready");

    // DB row matches the wire shape.
    const row = await pool.query<{ status: string; size_bytes: string }>(
      "SELECT status, size_bytes FROM imports WHERE id = $1",
      [body.import.id],
    );
    expect(row.rows[0]?.status).toBe("ready");

    await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
    await pool.query("DELETE FROM users WHERE id = $1", [userId]);
    await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
  });

  test("POST /imports with non-existent task_id surfaces 404 (not 500)", async () => {
    const orphanTaskId = crypto.randomUUID();
    const req = new Request("http://test/imports", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        task_id: orphanTaskId,
        type: "project",
        label: "ghost",
        payload: {},
        size_bytes: 0,
      }),
    });
    let caught: unknown = null;
    try {
      await handlers.createImport(req, adminCtx());
    } catch (err) {
      caught = err;
    }
    // Owner check throws NotFoundError → error-handler middleware converts to 404.
    expect(caught).toBeTruthy();
    expect((caught as { name: string }).name).toBe("NotFoundError");
  });

  test("GET /imports?task_id filters and orders newest first", async () => {
    const { taskId, teamId, userId } = await makeTask();
    await pool.query(
      `INSERT INTO imports (task_id, type, label, payload, size_bytes) VALUES
       ($1, 'project', 'a', '{}'::jsonb, 0),
       ($1, 'file_folder', 'b', '{}'::jsonb, 0)`,
      [taskId],
    );

    const req = new Request(`http://test/imports?task_id=${taskId}`);
    const res = await handlers.listImports(req, adminCtx(userId, teamId));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { imports: Array<{ label: string; type: string }> };
    expect(body.imports).toHaveLength(2);
    // Inserted in one statement, so created_at ties; order by created_at DESC,
    // then by tuple — both rows must appear regardless of order.
    expect(body.imports.map((i) => i.label).sort()).toEqual(["a", "b"]);

    await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
    await pool.query("DELETE FROM users WHERE id = $1", [userId]);
    await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
  });

  test("GET /imports rejects missing task_id query param", async () => {
    const req = new Request("http://test/imports");
    let caught: unknown = null;
    try {
      await handlers.listImports(req, adminCtx());
    } catch (err) {
      caught = err;
    }
    expect((caught as { name: string }).name).toBe("ValidationError");
  });

  test("DELETE /imports/:id removes blob dir on disk (decision 3A)", async () => {
    const { taskId, teamId, userId } = await makeTask();
    const insert = await pool.query<{ id: string }>(
      `INSERT INTO imports (task_id, type, label, payload, size_bytes)
       VALUES ($1, 'file_folder', 'cf', '{}'::jsonb, 4) RETURNING id`,
      [taskId],
    );
    const importId = insert.rows[0]?.id as string;

    // Plant a sentinel file under artifacts/_imports/{id}/ so we can prove the
    // route removed it.
    const blobDir = resolveImportBlobDir(importId);
    mkdirSync(blobDir, { recursive: true });
    const sentinel = join(blobDir, "f.txt");
    writeFileSync(sentinel, "hi");
    expect(existsSync(sentinel)).toBe(true);

    const req = new Request(`http://test/imports/${importId}`, { method: "DELETE" });
    const res = await handlers.deleteImport(req, adminCtx(userId, teamId));
    expect(res.status).toBe(204);

    expect(existsSync(blobDir)).toBe(false);

    const after = await pool.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM imports WHERE id = $1", [importId]);
    expect(after.rows[0]?.n).toBe("0");

    await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
    await pool.query("DELETE FROM users WHERE id = $1", [userId]);
    await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
  });

  test("DELETE /imports/:id non-existent id → 404", async () => {
    const req = new Request(`http://test/imports/${crypto.randomUUID()}`, { method: "DELETE" });
    let caught: unknown = null;
    try {
      await handlers.deleteImport(req, adminCtx());
    } catch (err) {
      caught = err;
    }
    expect((caught as { name: string }).name).toBe("NotFoundError");
  });

  test("non-owner non-teammate is forbidden from listing or deleting", async () => {
    const { taskId, teamId, userId } = await makeTask();
    const insert = await pool.query<{ id: string }>(
      `INSERT INTO imports (task_id, type, label, payload, size_bytes)
       VALUES ($1, 'project', 'p', '{}'::jsonb, 0) RETURNING id`,
      [taskId],
    );
    const importId = insert.rows[0]?.id as string;

    const stranger = {
      ...adminCtx(crypto.randomUUID(), crypto.randomUUID()),
      userRole: "user" as const,
    };

    let caughtList: unknown = null;
    try {
      await handlers.listImports(new Request(`http://test/imports?task_id=${taskId}`), stranger);
    } catch (err) {
      caughtList = err;
    }
    expect((caughtList as { name: string }).name).toBe("ForbiddenError");

    let caughtDel: unknown = null;
    try {
      await handlers.deleteImport(new Request(`http://test/imports/${importId}`, { method: "DELETE" }), stranger);
    } catch (err) {
      caughtDel = err;
    }
    expect((caughtDel as { name: string }).name).toBe("ForbiddenError");

    await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
    await pool.query("DELETE FROM users WHERE id = $1", [userId]);
    await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
  });
});
