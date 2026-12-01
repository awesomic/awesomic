import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { createCheckpoint } from "./checkpoints.ts";
import { serializeJsonbContent } from "./transcript-media.ts";
import { syncWorkspaceToProjectFiles } from "./workspace-sync.ts";

export interface LegacyBackfillReport {
  tasksScanned: number;
  runsScanned: number;
  sessionsCreated: number;
  checkpointsCreated: number;
  artifactsImported: number;
  commentsImported: number;
  skipped: Record<string, number>;
}

export interface LegacyBackfillOptions {
  artifactsRoot?: string;
  limit?: number;
  /**
   * Restrict the scan to a specific set of task IDs. Useful for smoke-running
   * the backfill against a single user's tasks before letting it loose on the
   * full prod corpus.
   */
  taskIds?: readonly string[];
}

interface LegacyTaskRow {
  id: string;
  title: string | null;
  agent_provider?: AgentProviderId | null;
}

interface LegacyRunRow {
  id: string;
  task_id: string;
  status: string | null;
  parent_run_id: string | null;
  payload: unknown;
  revision_feedback: string | null;
  created_at: Date | string | null;
  started_at: Date | string | null;
  ended_at: Date | string | null;
}

interface LegacyStepRow {
  run_id: string;
  phase: string;
  status: string | null;
  started_at: Date | string | null;
  ended_at: Date | string | null;
}

interface ImportedSessionResult {
  sessionId: string;
  created: boolean;
}

export interface LegacyArtifactImportPlan {
  runId: string;
  files: Array<{ sourceRelPath: string; destRelPath: string }>;
  previews: Array<{
    path: string;
    kind: "single" | "page" | "slide" | "html";
    label: string;
    group?: string;
    pageSlug?: string;
    slideIndex?: number;
    source: "legacy_import";
  }>;
}

export interface LegacyArtifactImportChainPlan {
  files: Array<{ runId: string; sourceRelPath: string; destRelPath: string }>;
  previews: LegacyArtifactImportPlan["previews"];
}

export async function backfillLegacyGenerationsToV2(
  pool: PgPool,
  options: LegacyBackfillOptions = {},
): Promise<LegacyBackfillReport> {
  const artifactsRoot = resolve(options.artifactsRoot ?? join(process.cwd(), ARTIFACT_PATHS.ROOT_DIR));
  const report: LegacyBackfillReport = {
    tasksScanned: 0,
    runsScanned: 0,
    sessionsCreated: 0,
    checkpointsCreated: 0,
    artifactsImported: 0,
    commentsImported: 0,
    skipped: {},
  };

  const tasks = await loadLegacyTasks(pool, options.limit, options.taskIds);
  for (const task of tasks) {
    report.tasksScanned++;
    const runs = await loadLegacyRuns(pool, task.id);
    report.runsScanned += runs.length;
    if (runs.length === 0) {
      increment(report.skipped, "no_legacy_runs");
      continue;
    }

    const cwdPath = join(artifactsRoot, task.id);
    await mkdir(cwdPath, { recursive: true });
    const brief = await loadOriginalBrief(pool, task.id, runs);
    await writeFileIfMissing(join(cwdPath, "brief.md"), brief || `# ${task.title ?? "Legacy task"}\n`);

    const steps = await loadLegacySteps(
      pool,
      runs.map((run) => run.id),
    );
    await writeFile(join(cwdPath, "legacy-history.md"), buildLegacyHistory(task, runs, steps), "utf-8");

    const canonical = chooseCanonicalRun(runs);
    const canonicalRunId = canonical?.id ?? null;
    if (!canonical) {
      increment(report.skipped, "no_canonical_run");
    } else {
      const chain = legacyRunChain(canonical, runs);
      const materialized = await materializeLegacyRunChain({
        artifactsRoot,
        cwdPath,
        runs: chain,
      });
      report.artifactsImported += materialized.artifactsImported;
      if (materialized.previews.length === 0) increment(report.skipped, "no_previewable_artifact");
    }

    const session = await ensureImportedSession(pool, {
      taskId: task.id,
      provider: task.agent_provider ?? "claude",
      cwdPath,
    });
    if (session.created) report.sessionsCreated++;

    await ensureSyntheticImportMessages(pool, {
      sessionId: session.sessionId,
      sequence: buildSyntheticChatSequence(brief, runs, steps),
    });

    const checkpoint = await ensureImportedCheckpoint(pool, {
      taskId: task.id,
      sessionId: session.sessionId,
      cwdPath,
      artifactsRoot,
    });
    if (checkpoint.created) report.checkpointsCreated++;

    const sync = await syncWorkspaceToProjectFiles(pool, {
      taskId: task.id,
      sessionId: session.sessionId,
      checkpointId: checkpoint.id,
      sourceRunId: canonicalRunId,
      cwdPath,
      sourceKind: "legacy_import",
    });
    report.artifactsImported += sync.synced;
    mergeSkipped(report.skipped, sync.skipped);

    report.commentsImported += await backfillLegacyComments(pool, task.id);
  }

  return report;
}

export function planLegacyArtifactImportFromFiles(runId: string, files: readonly string[]): LegacyArtifactImportPlan {
  const mapped = new Map<string, string>();
  const previews = new Map<string, LegacyArtifactImportPlan["previews"][number]>();

  for (const sourceRelPath of files) {
    const destRelPath = mapLegacyArtifactPath(sourceRelPath);
    if (!destRelPath) continue;
    mapped.set(sourceRelPath, destRelPath);
    if (destRelPath.toLowerCase().endsWith(".html")) {
      const preview = legacyPreviewForPath(destRelPath);
      if (preview) previews.set(preview.path, preview);
    }
  }

  return {
    runId,
    files: [...mapped.entries()].map(([sourceRelPath, destRelPath]) => ({ sourceRelPath, destRelPath })),
    previews: [...previews.values()],
  };
}

export function planLegacyArtifactImportChainFromFiles(
  runs: ReadonlyArray<{ runId: string; files: readonly string[] }>,
): LegacyArtifactImportChainPlan {
  const currentFiles = new Map<string, { runId: string; sourceRelPath: string; destRelPath: string }>();

  for (const run of runs) {
    const plan = planLegacyArtifactImportFromFiles(run.runId, run.files);
    for (const file of plan.files) {
      currentFiles.set(file.destRelPath, { runId: run.runId, ...file });
    }
  }

  const previews = new Map<string, LegacyArtifactImportPlan["previews"][number]>();
  for (const file of currentFiles.values()) {
    if (!file.destRelPath.toLowerCase().endsWith(".html")) continue;
    const preview = legacyPreviewForPath(file.destRelPath);
    if (preview) previews.set(preview.path, preview);
  }

  return { files: [...currentFiles.values()], previews: [...previews.values()] };
}

async function materializeLegacyRunChain(input: {
  artifactsRoot: string;
  cwdPath: string;
  runs: readonly LegacyRunRow[];
}): Promise<{ previews: LegacyArtifactImportPlan["previews"]; artifactsImported: number }> {
  const currentRoot = join(input.cwdPath, "legacy", "current");
  await mkdir(currentRoot, { recursive: true });
  const fileSets: Array<{ runId: string; runRoot: string; files: string[] }> = [];
  let imported = 0;

  // Walk each legacy run directory to feed `planLegacyArtifactImportChainFromFiles`
  // — that picks the canonical files for `legacy/current/`. We deliberately do
  // NOT mirror the full run tree into `legacy/runs/<runId>/`: that snapshot was
  // never read by anything (discovery already filters `legacy/runs/` out, the
  // agent only Reads `legacy/current/` + `legacy-history.md`), and on the prod
  // corpus it inflated each task's cwd by 50-100× because researcher reference
  // clones and per-phase JSON dumps weighed in at 50-100 MB. The `legacy-history.md`
  // summary and the checkpoint snapshot already cover historical context.
  for (const run of input.runs) {
    const runRoot = join(input.artifactsRoot, run.id);
    const relFiles = await listFilesRecursive(runRoot);
    fileSets.push({ runId: run.id, runRoot, files: relFiles });
  }

  const chainPlan = planLegacyArtifactImportChainFromFiles(
    fileSets.map((run) => ({ runId: run.runId, files: run.files })),
  );
  const runRoots = new Map(fileSets.map((run) => [run.runId, run.runRoot]));
  for (const item of chainPlan.files) {
    const runRoot = runRoots.get(item.runId);
    if (!runRoot) continue;
    await copyRelFile(runRoot, item.sourceRelPath, join(currentRoot, item.destRelPath));
    imported++;
  }

  const previews = chainPlan.previews;
  await writeFile(
    join(input.cwdPath, "somic-artifacts.json"),
    JSON.stringify(
      {
        preferredPath: previews[0]?.path ?? null,
        previews,
      },
      null,
      2,
    ),
    "utf-8",
  );

  return { previews, artifactsImported: imported };
}

/**
 * Phases whose step outputs are landing-page / deck artifacts the user
 * should see in the preview gallery. Researcher- and reviewer-side phases
 * also dump files (reference clones, screenshots, design-token JSON), but
 * those are tool data, not the generation itself — backfilling them as
 * previews shadowed the real `ui_design/index.html` and made the preview
 * default to a competitor clone.
 */
const ARTIFACT_PHASE_PREFIXES = ["ui_design", "revision_edit", "polish", "lp_design"];

function isArtifactPhase(phase: string): boolean {
  return ARTIFACT_PHASE_PREFIXES.some((prefix) => phase === prefix || phase.startsWith(`${prefix}_`));
}

function mapLegacyArtifactPath(sourceRelPath: string): string | null {
  const parts = sourceRelPath.split("/");
  if (parts.length < 2 || parts.some((part) => !part || part === "." || part === "..")) return null;
  const [phase, ...rest] = parts;
  const restPath = rest.join("/");
  if (!phase || !restPath) return null;
  if (!isArtifactPhase(phase)) return null;

  // MCP `deploy` tool snapshots the rendered page to a deploy-id directory.
  // It's a byte-identical copy of <phase>/index.html, just under a public
  // deploy URL. Skip — the canonical page already lives one level up, and
  // surfacing the deploy snapshot creates a duplicate preview that beats
  // the real one in insertion order.
  if (rest[0] === "artifacts" && rest[1] === "deploys") return null;

  const slide = presentationSlideIndex(phase);
  if (slide) return join("slides", `slide-${slide}`, restPath);

  const pageSlug = pageSlugFromPhase(phase);
  if (pageSlug) return join("pages", pageSlug, restPath);

  if (rest.length === 1 && restPath.toLowerCase().endsWith(".html") && basename(restPath) !== "index.html") {
    return join("pages", basename(restPath));
  }

  return restPath;
}

function legacyPreviewForPath(path: string): LegacyArtifactImportPlan["previews"][number] | null {
  const normalized = path.replace(/\\/g, "/");
  if (normalized === "index.html") {
    return {
      path: "legacy/current/index.html",
      kind: "single",
      label: "Imported preview",
      group: "legacy",
      source: "legacy_import",
    };
  }
  if (normalized.startsWith("pages/")) {
    const slug = normalized.endsWith("/index.html")
      ? dirname(normalized.replace(/^pages\//, ""))
      : basename(normalized, ".html");
    return {
      path: `legacy/current/${normalized}`,
      kind: "page",
      label: slug,
      group: "legacy",
      pageSlug: slug,
      source: "legacy_import",
    };
  }
  if (normalized.startsWith("slides/")) {
    const slideIndex = slideIndexFromPath(normalized);
    return {
      path: `legacy/current/${normalized}`,
      kind: "slide",
      label: slideIndex ? `slide-${String(slideIndex).padStart(2, "0")}` : basename(dirname(normalized)),
      group: "legacy",
      ...(slideIndex ? { slideIndex } : {}),
      source: "legacy_import",
    };
  }
  return {
    path: `legacy/current/${normalized}`,
    kind: "html",
    label: basename(normalized, ".html"),
    group: "legacy",
    source: "legacy_import",
  };
}

async function loadLegacyTasks(pool: PgPool, limit?: number, taskIds?: readonly string[]): Promise<LegacyTaskRow[]> {
  const params: unknown[] = [];
  const conditions: string[] = [
    // Anti-join on agent_sessions: tasks that already have an active v2
    // session are excluded so consecutive `--limit=N` runs are naturally
    // resumable. Without this the script re-walks the same prefix on every
    // invocation, since LIMIT lacks an OFFSET and ORDER BY t.id is stable.
    `NOT EXISTS (
      SELECT 1 FROM agent_sessions ags
       WHERE ags.task_id = t.id
         AND ags.status <> 'archived'
    )`,
  ];
  if (taskIds && taskIds.length > 0) {
    params.push([...taskIds]);
    conditions.push(`t.id = ANY($${params.length}::uuid[])`);
  }
  let limitClause = "";
  if (limit) {
    params.push(limit);
    limitClause = `LIMIT $${params.length}`;
  }
  const result = await pool.query<LegacyTaskRow>(
    `SELECT DISTINCT t.id, t.title, t.agent_provider
       FROM tasks t
       JOIN runs r ON r.task_id = t.id
      WHERE ${conditions.join(" AND ")}
      ORDER BY t.id ASC
      ${limitClause}`,
    params,
  );
  return result.rows;
}

async function loadLegacyRuns(pool: PgPool, taskId: string): Promise<LegacyRunRow[]> {
  const result = await pool.query<LegacyRunRow>(
    `SELECT id, task_id, status, parent_run_id, payload, revision_feedback, created_at, started_at, ended_at
       FROM runs
      WHERE task_id = $1
      ORDER BY COALESCE(started_at, created_at) ASC, id ASC`,
    [taskId],
  );
  return result.rows;
}

async function loadOriginalBrief(pool: PgPool, taskId: string, runs: readonly LegacyRunRow[]): Promise<string> {
  const message = await pool.query<{ content: string | null }>(
    `SELECT content
       FROM task_messages
      WHERE task_id = $1
        AND role = 'user'
      ORDER BY created_at ASC
      LIMIT 1`,
    [taskId],
  );
  const fromMessage = message.rows[0]?.content?.trim();
  if (fromMessage) return fromMessage;

  for (const run of runs) {
    const payload = normaliseJson(run.payload);
    const brief = readPayloadBrief(payload);
    if (brief) return brief;
  }
  return "";
}

async function loadLegacySteps(pool: PgPool, runIds: readonly string[]): Promise<LegacyStepRow[]> {
  if (runIds.length === 0) return [];
  const result = await pool.query<LegacyStepRow>(
    `SELECT run_id, phase, status, started_at, ended_at
       FROM steps
      WHERE run_id = ANY($1::uuid[])
      ORDER BY run_id ASC, started_at ASC NULLS LAST, phase ASC`,
    [runIds],
  );
  return result.rows;
}

export interface SyntheticChatMessage {
  role: "user" | "assistant";
  text: string;
}

const SYNTHETIC_BRIEF_PLACEHOLDER = "Imported legacy generation";
const SYNTHETIC_CLOSING_NOTE = "Imported files, preview metadata, and checkpoint are available in this v2 workspace.";

/**
 * Reconstruct a pre-v2 task as a turn-by-turn chat the user can read and
 * continue from.
 *
 * Pre-v2 runs stored each user prompt as `runs.revision_feedback` on the
 * follow-up run (the brief itself lives in `task_messages` and is passed in
 * as `brief`). Phase outcomes live on `steps`. The original backfill flattened
 * the whole thing into one giant assistant message — readable as a log,
 * unreadable as a conversation.
 *
 * Layout:
 *   1. `user`: original brief (or placeholder if none survives)
 *   2. for each run in start-time order:
 *      - on the FIRST run, emit the assistant phases-summary
 *      - on subsequent runs, emit `user` revision_feedback first (the prompt
 *        that triggered the run), then assistant phases-summary
 *   3. closing `assistant` note pointing at the imported workspace
 */
export function buildSyntheticChatSequence(
  brief: string,
  runs: readonly LegacyRunRow[],
  steps: readonly LegacyStepRow[],
): SyntheticChatMessage[] {
  const out: SyntheticChatMessage[] = [];
  out.push({ role: "user", text: brief.trim() || SYNTHETIC_BRIEF_PLACEHOLDER });

  const stepsByRun = new Map<string, LegacyStepRow[]>();
  for (const step of steps) {
    const list = stepsByRun.get(step.run_id) ?? [];
    list.push(step);
    stepsByRun.set(step.run_id, list);
  }

  const sortedRuns = [...runs].sort(
    (a, b) => runOrderTimestamp(a.started_at ?? a.created_at) - runOrderTimestamp(b.started_at ?? b.created_at),
  );

  for (const [index, run] of sortedRuns.entries()) {
    const feedback = (run.revision_feedback ?? "").trim();
    if (index > 0 && feedback) {
      out.push({ role: "user", text: feedback });
    }
    const phaseList = (stepsByRun.get(run.id) ?? []).map((s) => s.phase).filter(Boolean);
    const verb = index === 0 ? "Generation completed" : "Revision completed";
    const summary = phaseList.length > 0 ? `${verb}. Phases: ${phaseList.join(", ")}.` : `${verb}.`;
    out.push({ role: "assistant", text: summary });
  }

  out.push({ role: "assistant", text: SYNTHETIC_CLOSING_NOTE });
  return out;
}

function runOrderTimestamp(value: Date | string | null): number {
  if (!value) return 0;
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  return Number.isFinite(time) ? time : 0;
}

function buildLegacyHistory(
  task: LegacyTaskRow,
  runs: readonly LegacyRunRow[],
  steps: readonly LegacyStepRow[],
): string {
  const stepsByRun = new Map<string, LegacyStepRow[]>();
  for (const step of steps) {
    const list = stepsByRun.get(step.run_id) ?? [];
    list.push(step);
    stepsByRun.set(step.run_id, list);
  }

  const lines = [`# Legacy generation history`, "", `Task: ${task.title ?? task.id}`, ""];
  for (const run of runs) {
    lines.push(`## Run ${run.id}`);
    lines.push(`- Status: ${run.status ?? "unknown"}`);
    lines.push(`- Started: ${formatDate(run.started_at ?? run.created_at)}`);
    lines.push(`- Ended: ${formatDate(run.ended_at)}`);
    if (run.parent_run_id) lines.push(`- Parent run: ${run.parent_run_id}`);
    if (run.revision_feedback) lines.push(`- Revision feedback: ${run.revision_feedback}`);
    const runSteps = stepsByRun.get(run.id) ?? [];
    if (runSteps.length > 0) {
      lines.push("- Phases:");
      for (const step of runSteps) lines.push(`  - ${step.phase}: ${step.status ?? "unknown"}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

function chooseCanonicalRun(runs: readonly LegacyRunRow[]): LegacyRunRow | null {
  return [...runs].reverse().find((run) => run.status === "completed") ?? runs.at(-1) ?? null;
}

function legacyRunChain(canonical: LegacyRunRow, runs: readonly LegacyRunRow[]): LegacyRunRow[] {
  const byId = new Map(runs.map((run) => [run.id, run]));
  const chain: LegacyRunRow[] = [];
  const seen = new Set<string>();
  let current: LegacyRunRow | undefined = canonical;
  while (current && !seen.has(current.id)) {
    chain.unshift(current);
    seen.add(current.id);
    current = current.parent_run_id ? byId.get(current.parent_run_id) : undefined;
  }
  return chain;
}

async function ensureImportedSession(
  pool: PgPool,
  input: { taskId: string; provider: AgentProviderId; cwdPath: string },
): Promise<ImportedSessionResult> {
  const existing = await pool.query<{ id: string }>(
    `SELECT id
       FROM agent_sessions
      WHERE task_id = $1
        AND status <> 'archived'
      ORDER BY created_at ASC
      LIMIT 1`,
    [input.taskId],
  );
  const existingId = existing.rows[0]?.id;
  if (existingId) return { sessionId: existingId, created: false };

  const id = randomUUID();
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
     VALUES ($1, $2, $3, $4, 'idle')
     ON CONFLICT (task_id) WHERE status <> 'archived' DO NOTHING`,
    [id, input.taskId, input.provider, input.cwdPath],
  );
  const row = await pool.query<{ id: string }>(
    `SELECT id
       FROM agent_sessions
      WHERE task_id = $1
        AND status <> 'archived'
      ORDER BY created_at ASC
      LIMIT 1`,
    [input.taskId],
  );
  return { sessionId: row.rows[0]?.id ?? id, created: !existingId };
}

async function ensureSyntheticImportMessages(
  pool: PgPool,
  input: { sessionId: string; sequence: readonly SyntheticChatMessage[] },
): Promise<void> {
  const existing = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM agent_messages WHERE session_id = $1`,
    [input.sessionId],
  );
  if (Number(existing.rows[0]?.count ?? 0) > 0) return;

  const now = new Date();
  for (const [i, message] of input.sequence.entries()) {
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, $3, $4, 'message', $5::jsonb, $6)
       ON CONFLICT (session_id, seq) DO NOTHING`,
      [
        randomUUID(),
        input.sessionId,
        i + 1,
        message.role,
        serializeJsonbContent({ type: "message", role: message.role, text: message.text }),
        now,
      ],
    );
  }
}

async function ensureImportedCheckpoint(
  pool: PgPool,
  input: { taskId: string; sessionId: string; cwdPath: string; artifactsRoot: string },
): Promise<{ id: string; created: boolean }> {
  const existing = await pool.query<{ id: string }>(
    `SELECT id
       FROM checkpoints
      WHERE task_id = $1
        AND triggered_by = 'imported'
      ORDER BY created_at ASC
      LIMIT 1`,
    [input.taskId],
  );
  const existingId = existing.rows[0]?.id;
  if (existingId) return { id: existingId, created: false };

  const checkpoint = await createCheckpoint(pool, {
    taskId: input.taskId,
    sessionId: input.sessionId,
    cwdPath: input.cwdPath,
    triggeredBy: "imported",
    note: "Imported legacy generation",
    artifactsRoot: input.artifactsRoot,
  });
  return { id: checkpoint.id, created: true };
}

async function backfillLegacyComments(pool: PgPool, taskId: string): Promise<number> {
  const result = await pool.query(
    `INSERT INTO agent_task_comments (
       task_id, source_comment_id, source_run_id, target_artifact_run_id,
       step_id, artifact_version, node_id, x, y, text, status, author,
       viewport, target_path, target_artifact_phase, page_slug, scope,
       created_at, updated_at, resolved_at
     )
     SELECT
       r.task_id, ec.id, ec.run_id, ec.target_artifact_run_id,
       ec.step_id, ec.artifact_version, ec.node_id, ec.x, ec.y, ec.text,
       ec.status, ec.author, COALESCE(NULLIF(ec.viewport, ''), 'desktop'),
       CASE
         WHEN COALESCE(NULLIF(ec.page_slug, ''), 'index') = 'index' THEN 'index.html'
         ELSE COALESCE(NULLIF(ec.page_slug, ''), 'index') || '.html'
       END,
       ec.target_artifact_phase,
       COALESCE(NULLIF(ec.page_slug, ''), 'index'),
       COALESCE(NULLIF(ec.scope, ''), 'page'),
       ec.created_at, COALESCE(ec.resolved_at, ec.created_at), ec.resolved_at
     FROM element_comments ec
     JOIN runs r ON r.id = ec.run_id
     WHERE r.task_id = $1
     ON CONFLICT (source_comment_id) DO NOTHING`,
    [taskId],
  );
  return result.rowCount ?? 0;
}

async function listFilesRecursive(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = relative(root, abs).replace(/\\/g, "/");
      if (entry.isDirectory()) await walk(abs);
      else if (entry.isFile()) out.push(rel);
    }
  }
  await walk(root);
  return out.sort();
}

async function copyRelFile(root: string, sourceRelPath: string, destAbsPath: string): Promise<void> {
  const source = join(root, sourceRelPath);
  const s = await stat(source).catch(() => null);
  if (!s?.isFile()) return;
  await mkdir(dirname(destAbsPath), { recursive: true });
  await copyFile(source, destAbsPath);
}

async function writeFileIfMissing(path: string, content: string): Promise<void> {
  const exists = await stat(path).then(
    () => true,
    () => false,
  );
  if (!exists) await writeFile(path, content, "utf-8");
}

function presentationSlideIndex(phase: string): string | null {
  const match = /^ui_design_presentations_p_slide_(\d+)$/i.exec(phase);
  return match?.[1]?.padStart(2, "0") ?? null;
}

function pageSlugFromPhase(phase: string): string | null {
  const match = /^(?:ui_design|revision_edit)_p_(.+)$/i.exec(phase);
  return match?.[1] ?? null;
}

function slideIndexFromPath(path: string): number | null {
  const match = /(?:^|\/)slide-(\d+)(?:\/|$)/i.exec(path);
  return match ? Number(match[1]) : null;
}

function normaliseJson(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return raw as Record<string, unknown>;
}

function readPayloadBrief(payload: Record<string, unknown>): string {
  const candidates = [payload.brief, payload.prompt, payload.description, payload.user_brief];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  const site = payload.site;
  if (site && typeof site === "object") {
    const brief = (site as Record<string, unknown>).brief;
    if (typeof brief === "string" && brief.trim()) return brief.trim();
  }
  return "";
}

function formatDate(value: Date | string | null | undefined): string {
  if (!value) return "unknown";
  return value instanceof Date ? value.toISOString() : value;
}

function increment(skipped: Record<string, number>, reason: string): void {
  skipped[reason] = (skipped[reason] ?? 0) + 1;
}

function mergeSkipped(target: Record<string, number>, source: Record<string, number>): void {
  for (const [key, value] of Object.entries(source)) target[key] = (target[key] ?? 0) + value;
}
