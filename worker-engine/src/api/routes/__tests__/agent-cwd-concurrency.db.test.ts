/**
 * Visual-editor saves (`PUT /agent/sessions/:id/files/<rel>` with `If-Match`)
 * racing other writers of the same project file, on real PostgreSQL.
 *
 * Real: the route handler, its transaction and locks (task row, project row,
 * the per-path advisory lock, Files row `FOR UPDATE`), the Files-panel text
 * save handler, the Files upsert (`syncWorkspaceFileToProjectFiles`), the
 * agent's turn-scoped workspace sync, the Drive mirror's `writeVersion`, the
 * host-tree quarantine-and-verify replace, the `/proc` open-writer probe, the
 * local-disk blob store and the filesystem. Several users, each in their own
 * chat of one project, share the project's canonical tree.
 *
 * Faked: the project VM's Drive (the in-memory `createFakeProjectDriveAccess`,
 * whose compare-and-rename stands in for the in-VM script) and the mirror
 * refresh trigger (the test calls `writeVersion` itself, as the refresh does).
 *
 * Every race runs `CONCURRENCY_ITERATIONS` times (default 20) with shuffled
 * start order and random jitter, so an unlocked window would show.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pg from "pg";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import { syncWorkspaceFileToProjectFiles, syncWorkspaceToProjectFiles } from "@/agent/workspace-sync.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { ProjectAccessContext } from "@/api/middleware/project-access.ts";
import { createDriveMirrorFilesStore } from "@/project-files/drive-mirror-files-store.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { lockProjectFilePath } from "@/project-files/project-file-path-lock.ts";
import { createProjectTreeFilesSource } from "@/project-files/project-tree-files-source.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "@/sandbox/project-drive-access.ts";
import { LocalDiskDriver } from "@/storage/local-disk-driver.ts";
import { createAgentCwdHandler } from "../agent-cwd.ts";
import { SESSION_FILE_CHANGED } from "../agent-cwd-write-precondition.ts";
import { createFileContentHandlers } from "../files-content-handlers.ts";
import type { FileRow } from "../files-helpers.ts";

const DB_AVAILABLE = await isDbReachable();
const requestedIterations = Number(process.env.CONCURRENCY_ITERATIONS);
// Anything but a positive whole number would run the races zero times and pass vacuously.
const ITERATIONS = Number.isInteger(requestedIterations) && requestedIterations > 0 ? requestedIterations : 20;
const WRITERS = 12;
const MAX_BYTES = 10 * 1024 * 1024;

type Mode = "host" | "drive";
interface Chat {
  userId: string;
  taskId: string;
  sessionId: string;
}
interface Outcome {
  status: number;
  code?: string;
  persistence?: string;
}

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const jitter = () => Bun.sleep(Math.random() * 4);
const shuffle = <T>(items: T[]) => items.sort(() => Math.random() - 0.5);

/** The one item of `items`, asserted. */
function only<T>(items: readonly T[]): T {
  expect(items).toHaveLength(1);
  return items[0] as T;
}

function tally(outcomes: Outcome[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const outcome of outcomes) {
    const key = outcome.code ? `${outcome.status} ${outcome.code}` : String(outcome.status);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

describe.skipIf(!DB_AVAILABLE || process.platform !== "linux")("visual editor saves under real concurrency", () => {
  let seedPool: PgPool;
  let pool: PgPool;
  let parent: string;
  let cwd: string;
  let storage: LocalDiskDriver;
  let fake = createFakeProjectDriveAccess({ bootstrapped: true });
  const teamId = randomUUID();
  const projectId = randomUUID();
  const chats: Chat[] = [];
  const report: Record<string, Record<string, number>> = {};

  beforeAll(async () => {
    seedPool = await getTestPool();
    // Its own pool, sized so every concurrent save holds a real connection at once.
    pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test",
      max: WRITERS * 3,
    });
    parent = await mkdtemp(join(tmpdir(), "cwd-concurrency-"));
    cwd = join(parent, "projects", projectId);
    await mkdir(cwd, { recursive: true });
    storage = new LocalDiskDriver({ root: join(parent, "storage") });
    const ownerId = randomUUID();
    await seedPool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'concurrency', $2)`, [
      teamId,
      `cwd-concurrency-${teamId}`,
    ]);
    const store = createAgentSessionStore(seedPool);
    for (let i = 0; i < WRITERS + 1; i++) {
      const userId = i === 0 ? ownerId : randomUUID();
      await seedPool.query(
        `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'writer', $3)`,
        [userId, `cwd-concurrency-${userId}@test.local`, teamId],
      );
      await seedPool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, $3)`, [
        teamId,
        userId,
        i === 0 ? "owner" : "member",
      ]);
      if (i === 0) {
        await seedPool.query(
          `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
           VALUES ($1, $2, 'concurrency', $3, 'team', 'edit', $4)`,
          [projectId, teamId, `cwd-concurrency-${projectId}`, ownerId],
        );
      }
      const taskId = randomUUID();
      await seedPool.query(
        `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'chat', $2, $3, $4)`,
        [taskId, teamId, userId, projectId],
      );
      const session = await store.getOrCreate({ taskId, provider: "claude", cwdPath: cwd });
      chats.push({ userId, taskId, sessionId: session.id });
    }
  });

  afterAll(async () => {
    configureDriveWriteThrough(null);
    console.log(`concurrency outcomes (${ITERATIONS} iterations each):\n${JSON.stringify(report, null, 2)}`);
    await pool?.end();
    await seedPool?.query(`UPDATE project_files SET current_version_id = NULL WHERE project_id = $1`, [projectId]);
    await seedPool?.query(`DELETE FROM project_activity_events WHERE project_id = $1`, [projectId]);
    await seedPool?.query(`DELETE FROM project_files WHERE project_id = $1`, [projectId]);
    // Their agent_sessions and agent_messages go with them (ON DELETE CASCADE, migrations 083 and 092).
    await seedPool?.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
    await seedPool?.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await seedPool?.query(`DELETE FROM memberships WHERE team_id = $1`, [teamId]);
    await seedPool?.query(`DELETE FROM users WHERE team_id = $1`, [teamId]);
    await seedPool?.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    if (parent) await rm(parent, { recursive: true, force: true });
  });

  function bump(name: string, key: string, count = 1) {
    const counts = report[name] ?? {};
    counts[key] = (counts[key] ?? 0) + count;
    report[name] = counts;
  }

  function record(name: string, outcomes: Outcome[]) {
    for (const [key, count] of Object.entries(tally(outcomes))) bump(name, key, count);
  }

  /** Count which interleaving an iteration hit, so the report shows every order was exercised. */
  function recordClass(name: string, label: string) {
    bump(name, label);
  }

  function chat(index: number): Chat {
    const found = chats[index];
    if (!found) throw new Error(`no chat ${index}`);
    return found;
  }

  /** The project's Files writes land on its (fake) Drive, or on the host tree with Files as the version store. */
  function useMode(mode: Mode) {
    fake = createFakeProjectDriveAccess({ bootstrapped: true });
    configureDriveWriteThrough(
      mode === "drive"
        ? {
            access: fake.access,
            isProjectOnDrive: async (id) => id === projectId,
            holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
            refreshMirror: async () => {},
            proxyOrigin: "https://worker.somic.test",
          }
        : null,
    );
  }

  function authCtx(userId: string): AuthContext {
    return {
      userId,
      email: `cwd-concurrency-${userId}@test.local`,
      name: "Writer",
      userRole: "user",
      sessionToken: "token",
      teamId,
      teamName: "concurrency",
      teamRole: "member",
    };
  }

  const handler = () => createAgentCwdHandler(pool, createAgentSessionStore(pool), () => {}, storage);

  /** One visual-editor save as the browser sends it; a thrown route error becomes its status. */
  async function visualSave(chat: Chat, path: string, body: string, readSha: string | null): Promise<Outcome> {
    const headers: Record<string, string> = readSha ? { "If-Match": `"${readSha}"` } : {};
    try {
      const res = await handler().write(
        new Request("http://test/x", { method: "PUT", body, headers }),
        chat.sessionId,
        path,
        authCtx(chat.userId),
      );
      const json = (await res.json()) as { persistence?: string };
      return { status: res.status, persistence: json.persistence };
    } catch (error) {
      const e = error as { statusCode?: number; code?: string; message?: string };
      if (e.statusCode === undefined) throw error;
      return { status: e.statusCode, code: e.code };
    }
  }

  /** One Files-panel text-editor save of `fileId`, read at `versionId`. */
  async function filesSave(chat: Chat, fileId: string, versionId: string, content: string): Promise<Outcome> {
    const ctx: ProjectAccessContext = {
      ...authCtx(chat.userId),
      teamRole: "member",
      projectId,
      projectTeamId: teamId,
      projectRole: "editor",
      projectVisibility: "team",
      projectDefaultAccess: "edit",
      marketplaceTalentOnly: false,
    } as ProjectAccessContext;
    const handlers = createFileContentHandlers({
      pool,
      fileIdFromUrl: () => fileId,
      versionNumberFromUrl: () => 1,
      loadFile: async (id) =>
        (await pool.query<FileRow>(`SELECT * FROM project_files WHERE id = $1`, [id])).rows[0] ?? null,
      storage,
    });
    const res = await handlers.textSave(
      new Request(`http://x/files/${fileId}/text-save`, {
        method: "POST",
        headers: { "If-Match": versionId, "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
      }),
      ctx,
    );
    return { status: res.status };
  }

  /** Seed `path` with `bytes` as Files version 1, in the host tree or on the Drive. */
  async function seed(mode: Mode, path: string, bytes: string) {
    if (mode === "host") {
      await mkdir(dirname(join(cwd, path)), { recursive: true });
      await writeFile(join(cwd, path), bytes);
    } else {
      const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
      await lease.writeFile(path, new TextEncoder().encode(bytes));
      await lease.release();
    }
    const committed = await syncWorkspaceFileToProjectFiles(seedPool, {
      taskId: chat(0).taskId,
      sessionId: chat(0).sessionId,
      path,
      sourceKind: "user_edit",
      bytes: Buffer.from(bytes),
      storage,
    });
    return { fileId: committed.fileId, versionId: committed.versionId, sha: sha256(bytes) };
  }

  /** The bytes the project tree shows at `path`: the host file or the Drive file. */
  async function treeBytes(mode: Mode, path: string): Promise<string | null> {
    if (mode === "host") return readFile(join(cwd, path), "utf8").catch(() => null);
    const bytes = fake.fileBytes(projectId, path);
    return bytes ? new TextDecoder().decode(bytes) : null;
  }

  /** Entries beside `path` in the tree: a leftover temp or quarantine copy would show here. */
  async function treeSiblings(mode: Mode, path: string): Promise<string[]> {
    const folder = dirname(path);
    if (mode === "host") return (await readdir(join(cwd, folder))).sort();
    return fake
      .paths(projectId)
      .filter((p) => p.startsWith(`${folder}/`) && !p.slice(folder.length + 1).includes("/"))
      .map((p) => p.slice(folder.length + 1));
  }

  /** Files' view of `path`: its live rows, its versions' bytes oldest first, and the current bytes. */
  async function filesState(path: string) {
    const rows = await pool.query<{ id: string; current_version_id: string }>(
      `SELECT id, current_version_id FROM project_files
        WHERE project_id = $1 AND deleted_at IS NULL AND lower(metadata->>'source_path') = lower($2)`,
      [projectId, path],
    );
    const fileId = rows.rows[0]?.id ?? "";
    const versions = await pool.query<{ id: string; version_number: number; storage_path: string }>(
      `SELECT id, version_number, storage_path FROM project_file_versions WHERE file_id = $1 ORDER BY version_number`,
      [fileId],
    );
    const history: string[] = [];
    for (const version of versions.rows) {
      history.push(await new Response(await storage.getStream(version.storage_path)).text());
    }
    const current = await createProjectTreeFilesSource(pool, storage, projectId).read(path, MAX_BYTES);
    return {
      liveRows: rows.rows.length,
      currentVersionId: rows.rows[0]?.current_version_id ?? null,
      versionNumbers: versions.rows.map((v) => Number(v.version_number)),
      history,
      current: current ? new TextDecoder().decode(current) : null,
    };
  }

  for (const mode of ["host", "drive"] as const) {
    // User job: twelve teammates, each in their own chat, open the same page in
    // the visual editor and press Save at once. One save lands; every other one
    // is told the page changed. Nothing is half-saved or saved twice.
    test(`${mode}: ${WRITERS} conditional saves of one page from one base — one 2xx, the rest 412`, async () => {
      useMode(mode);
      for (let i = 0; i < ITERATIONS; i++) {
        const path = `s1-${mode}/i${i}/index.html`;
        const base = await seed(mode, path, `<h1>base ${i}</h1>`);
        const bodies = chats.slice(1).map((_, w) => `<h1>writer ${w} iteration ${i}</h1>`);
        const outcomes = await Promise.all(
          shuffle(bodies.map((body, w) => ({ body, w }))).map(async ({ body, w }) => {
            await jitter();
            return { w, outcome: await visualSave(chat(w + 1), path, body, base.sha) };
          }),
        );
        record(
          `1 ${mode} same-base saves`,
          outcomes.map((o) => o.outcome),
        );
        const winners = outcomes.filter((o) => o.outcome.status === 200);
        for (const loser of outcomes.filter((o) => o.outcome.status !== 200)) {
          expect(loser.outcome).toEqual({ status: 412, code: SESSION_FILE_CHANGED });
        }
        const winner = only(winners);
        const winnerBody = bodies[winner.w] ?? "";
        expect(winner.outcome.persistence).toBe("durable");
        expect(await treeBytes(mode, path)).toBe(winnerBody);
        expect(await treeSiblings(mode, path)).toEqual(["index.html"]);
        const files = await filesState(path);
        expect(files.liveRows).toBe(1);
        expect(files.versionNumbers).toEqual([1, 2]);
        expect(files.history).toEqual([`<h1>base ${i}</h1>`, winnerBody]);
        expect(files.current).toBe(winnerBody);
      }
    }, 300_000);

    // User job: one teammate saves the page in the visual editor while another
    // saves the same file from the Files text editor, both from the same
    // version. Files never silently loses the Files edit: either the Files save
    // lands and the visual save cannot supersede it, or the visual save lands
    // and the Files save is told it is stale.
    test(`${mode}: visual saves racing Files-panel saves of one file never silently supersede`, async () => {
      useMode(mode);
      for (let i = 0; i < ITERATIONS; i++) {
        const path = `s2-${mode}/i${i}/index.html`;
        const base = await seed(mode, path, `<h1>base ${i}</h1>`);
        const filesDelayMs = mode === "host" ? 20 : 30;
        const racers = shuffle([
          ...[0, 1, 2].map((k) => ({
            kind: "visual" as const,
            body: `<h1>visual ${k} ${i}</h1>`,
            chat: chat(k + 1),
          })),
          ...[0, 1, 2].map((k) => ({ kind: "files" as const, body: `<h1>files ${k} ${i}</h1>`, chat: chat(k + 4) })),
        ]);
        const outcomes = await Promise.all(
          racers.map(async (racer) => {
            await jitter();
            // The Files save is the quicker request; a random head start for the visual saves covers both orders.
            if (racer.kind === "files") await Bun.sleep(Math.random() * filesDelayMs);
            const outcome =
              racer.kind === "visual"
                ? await visualSave(racer.chat, path, racer.body, base.sha)
                : await filesSave(racer.chat, base.fileId, base.versionId, racer.body);
            return { ...racer, outcome };
          }),
        );
        record(
          `2 ${mode} visual`,
          outcomes.filter((o) => o.kind === "visual").map((o) => o.outcome),
        );
        record(
          `2 ${mode} files`,
          outcomes.filter((o) => o.kind === "files").map((o) => o.outcome),
        );
        const filesWins = outcomes.filter((o) => o.kind === "files" && o.outcome.status === 200);
        const visualWins = outcomes.filter((o) => o.kind === "visual" && o.outcome.status === 200);
        for (const o of outcomes.filter((o) => o.outcome.status !== 200)) {
          expect(o.outcome.status).toBe(o.kind === "files" ? 409 : 412);
        }
        expect(filesWins.length).toBeLessThanOrEqual(1);
        expect(visualWins.length).toBeLessThanOrEqual(1);
        const files = await filesState(path);
        // Exactly one new Files version, whoever made it.
        expect(files.liveRows).toBe(1);
        expect(files.versionNumbers).toEqual([1, 2]);
        recordClass(`2 ${mode} interleaving`, filesWins.length === 1 ? "Files save first" : "visual save first");
        if (filesWins.length === 1) {
          // The Files edit stands as the current version; no visual save superseded it.
          expect(files.current).toBe(only(filesWins).body);
          if (mode === "drive") {
            expect(visualWins).toHaveLength(0);
            expect(await treeBytes(mode, path)).toBe(only(filesWins).body);
          } else {
            // Off the Drive a Files save never touches the host tree, so a visual save
            // that read the host may land there, but only as workspace-only.
            for (const v of visualWins) expect(v.outcome.persistence).toBe("workspace_only");
            expect(await treeBytes(mode, path)).toBe(visualWins[0]?.body ?? `<h1>base ${i}</h1>`);
          }
        } else {
          expect(visualWins).toHaveLength(1);
          const visualWin = only(visualWins);
          expect(visualWin.outcome.persistence).toBe("durable");
          expect(files.current).toBe(visualWin.body);
          expect(await treeBytes(mode, path)).toBe(visualWin.body);
        }
        expect(await treeSiblings(mode, path)).toEqual(["index.html"]);
      }
    }, 300_000);

    // User job: a teammate saves the page in the visual editor while another
    // chat's agent rewrites the same page. The agent's newer page is never
    // overwritten by the stale save, and the agent's write always reaches Files.
    test(`${mode}: a visual save racing another chat's agent write never overwrites or loses the agent's bytes`, async () => {
      useMode(mode);
      const agent = chat(WRITERS);
      const styles = { host: ["in-place", "rename", "child-process"], drive: ["drive"] }[mode];
      for (let i = 0; i < ITERATIONS; i++) {
        const path = `s3-${mode}/i${i}/index.html`;
        const base = await seed(mode, path, `<h1>base ${i}</h1>`);
        const agentBody = `<h1>agent ${i}</h1>`;
        const visualBodies = [0, 1].map((k) => `<h1>visual ${k} ${i}</h1>`);
        const style = styles[i % styles.length] ?? "in-place";
        let agentWroteAt = 0;
        const agentTurn = async () => {
          // Spread across a save's whole span: before its read, inside its locked window, after its commit.
          await Bun.sleep(Math.random() * 25);
          await agentWrite(mode, style, path, agentBody);
          agentWroteAt = performance.now();
          await agentSync(mode, agent, path, agentBody);
        };
        const results = await Promise.all([
          agentTurn().then(() => null),
          ...visualBodies.map(async (body, k) => {
            await jitter();
            const startedAt = performance.now();
            const outcome = await visualSave(chat(k + 1), path, body, base.sha);
            return { body, outcome, startedAt, endedAt: performance.now() };
          }),
        ]);
        const visuals = results.filter((r) => r !== null);
        record(
          `3 ${mode} visual vs agent (${style})`,
          visuals.map((v) => v.outcome),
        );
        for (const v of visuals) {
          const during = agentWroteAt > v.startedAt && agentWroteAt < v.endedAt;
          const when =
            agentWroteAt <= v.startedAt
              ? "agent wrote before the save"
              : during
                ? "agent wrote during the save"
                : "agent wrote after the save";
          recordClass(`3 ${mode} interleaving`, `${when}: ${v.outcome.status}`);
        }
        for (const v of visuals) expect([200, 412]).toContain(v.outcome.status);
        const wins = visuals.filter((v) => v.outcome.status === 200);
        expect(wins.length).toBeLessThanOrEqual(1);
        // The agent's write is the newest thing in the tree and in Files, every time.
        expect(await treeBytes(mode, path)).toBe(agentBody);
        expect(await treeSiblings(mode, path)).toEqual(["index.html"]);
        const files = await filesState(path);
        expect(files.liveRows).toBe(1);
        expect(files.current).toBe(agentBody);
        // A visual save that landed did so before the agent's write, never over it.
        expect(files.history).toEqual([`<h1>base ${i}</h1>`, ...wins.map((w) => w.body), agentBody]);
      }
    }, 300_000);
  }

  /** The agent's write of the shared tree: on the host (three ways a process writes a file) or on the Drive. */
  async function agentWrite(mode: Mode, style: string, path: string, body: string) {
    const abs = join(cwd, path);
    if (mode === "drive") {
      const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
      await lease.writeFile(path, new TextEncoder().encode(body));
      await lease.release();
    } else if (style === "in-place") {
      await writeFile(abs, body);
    } else if (style === "rename") {
      const temp = `${abs}.agent-${randomUUID()}`;
      await writeFile(temp, body);
      await rename(temp, abs);
    } else {
      const child = Bun.spawn(["sh", "-c", 'printf %s "$0" > "$1"', body, abs]);
      expect(await child.exited).toBe(0);
    }
  }

  /** The agent turn's end: its touched path into Files (host), or the Drive mirror refresh (Drive). */
  async function agentSync(mode: Mode, agent: Chat, path: string, body: string) {
    if (mode === "host") {
      await syncWorkspaceToProjectFiles(pool, {
        taskId: agent.taskId,
        sessionId: agent.sessionId,
        cwdPath: cwd,
        sourceKind: "agent_write",
        storage,
        touchedFiles: [{ path, deleted: false }],
      });
      return;
    }
    // The refresh compares against the version it read; a save that committed in between makes it read again.
    const mirror = createDriveMirrorFilesStore(pool, storage);
    for (let attempt = 0; attempt < 20; attempt++) {
      const expected = (await filesState(path)).currentVersionId;
      const result = await mirror.writeVersion({
        projectId,
        path,
        bytes: new TextEncoder().encode(body),
        expectedVersionId: expected,
      });
      if (result !== "conflict") return;
    }
    throw new Error("the mirror refresh never caught up with the Files version");
  }

  // User job: two teammates save different pages of one project at once; one
  // page's save never waits on the other's. A case variant of a path is the
  // same Files entry, so it waits.
  test("host: the save lock is per path — another path never waits, a case variant does", async () => {
    useMode("host");
    for (let i = 0; i < 10; i++) {
      const held = `s4/i${i}/page.html`;
      const other = `s4/i${i}/other.html`;
      const [heldBase, otherBase] = [await seed("host", held, "held"), await seed("host", other, "other")];
      const blocker = await pool.connect();
      let committed = false;
      try {
        await blocker.query("BEGIN");
        // Another writer holds the lock under the case variant of the path.
        await lockProjectFilePath(blocker, projectId, held.toUpperCase());
        let caseVariantDone = false;
        const caseVariant = visualSave(chat(1), held, "held saved", heldBase.sha).then((o) => {
          caseVariantDone = true;
          return o;
        });
        const otherSave = await Promise.race([
          visualSave(chat(2), other, "other saved", otherBase.sha),
          Bun.sleep(5_000).then(() => "blocked" as const),
        ]);
        expect(otherSave).toMatchObject({ status: 200 });
        await Bun.sleep(200);
        expect(caseVariantDone).toBe(false);
        await blocker.query("COMMIT");
        committed = true;
        expect(await caseVariant).toMatchObject({ status: 200 });
      } finally {
        // A failed iteration must not return the connection to the pool still holding the path lock.
        if (!committed) await blocker.query("ROLLBACK").catch(() => undefined);
        blocker.release();
      }
    }
    // And many distinct paths at once all land, each with its own bytes.
    for (let i = 0; i < ITERATIONS; i++) {
      const paths = chats.slice(1).map((_, w) => `s4-many/i${i}/page-${w}.html`);
      const bases = await Promise.all(paths.map((path) => seed("host", path, `base ${path}`)));
      const outcomes = await Promise.all(
        shuffle(paths.map((path, w) => ({ path, w }))).map(async ({ path, w }) => {
          await jitter();
          return visualSave(chat(w + 1), path, `saved ${path}`, bases[w]?.sha ?? "");
        }),
      );
      record("4 host distinct paths", outcomes);
      expect(outcomes.every((o) => o.status === 200)).toBe(true);
      for (const path of paths) {
        expect(await treeBytes("host", path)).toBe(`saved ${path}`);
        expect((await filesState(path)).versionNumbers).toEqual([1, 2]);
      }
    }
  }, 300_000);

  // User job: a teammate saves the page while another process on the worker
  // still has it open for writing. Replacing it would leave that writer
  // writing into a deleted copy, so the save is refused and the write stays.
  test("host: a file another process holds open for writing refuses the conditional save", async () => {
    useMode("host");
    const outcomes: Outcome[] = [];
    for (let i = 0; i < 10; i++) {
      const path = `s5/i${i}/index.html`;
      const base = await seed("host", path, "<h1>base</h1>");
      const abs = join(cwd, path);
      const writer = Bun.spawn(["sh", "-c", 'exec 3>>"$0"; echo ready; read line; printf %s "$line" >&3', abs], {
        stdin: "pipe",
        stdout: "pipe",
      });
      try {
        const reader = writer.stdout.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n");
        const refused = await visualSave(chat(1), path, "<h1>mine</h1>", base.sha);
        outcomes.push(refused);
        expect(refused).toEqual({ status: 412, code: SESSION_FILE_CHANGED });
        writer.stdin.write("<p>appended</p>\n");
        await writer.stdin.end();
        expect(await writer.exited).toBe(0);
      } finally {
        // A failed iteration never leaves the writer waiting on its stdin.
        if (writer.exitCode === null) writer.kill();
      }
      expect(await readFile(abs, "utf8")).toBe("<h1>base</h1><p>appended</p>");
      expect(await treeSiblings("host", path)).toEqual(["index.html"]);
      expect((await filesState(path)).versionNumbers).toEqual([1]);
      // With the writer gone, a save from the bytes now there lands.
      const landed = await visualSave(chat(1), path, "<h1>mine</h1>", sha256("<h1>base</h1><p>appended</p>"));
      outcomes.push(landed);
      expect(landed.status).toBe(200);
    }
    record("5 host open writer then retry", outcomes);
  }, 120_000);
});
