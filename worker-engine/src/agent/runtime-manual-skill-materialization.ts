import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import { marketplaceTalentChatOtherAuthorSql } from "@/projects/collaboration.ts";
import { WorkerError } from "@/shared/errors.ts";
import {
  type ManualSkillManifestFile,
  parseManualSkillManifestFiles,
  parseManualSkillManifestObject,
} from "@/skills/manual-skill-manifest.ts";
import { canReadSkill } from "@/skills/skill-access.ts";
import type { ResolvedRuntimeSkillBinding } from "./skill-bindings.ts";
import { USER_TURN_MESSAGE_TYPES_SQL } from "./user-turn-message-types.ts";
import {
  resolveClaimedWorkspaceMode,
  resolveExistingChatContextForTaskWorkspace,
  safeSkillSlug,
  writeWorkspaceSkillFiles,
} from "./workspace.ts";

const FROZEN_PROMPT_MANUAL_SKILL_SQL = `
SELECT s.slug,
       s.source_kind,
       sb.version_id::text AS version_id,
       sv.manifest
  FROM agent_messages current_message
  JOIN agent_sessions current_session
    ON current_session.id = current_message.session_id
   AND current_session.task_id = $6
  JOIN agent_messages source_message
    ON source_message.id = $4
   AND source_message.session_id = current_session.id
   AND source_message.role = 'user'
   AND source_message.message_type = 'message'
   AND (
     source_message.id = current_message.id
     OR source_message.seq < current_message.seq
   )
  JOIN skill_bindings sb
    ON sb.scope_type = 'prompt'
   AND sb.scope_id = source_message.id
  JOIN skills s ON s.id = sb.skill_id
  LEFT JOIN skill_versions sv
    ON sv.id = sb.version_id
   AND sv.skill_id = sb.skill_id
 WHERE current_message.id = $5
   AND current_message.role = 'user'
   AND current_message.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
   AND current_message.content #>> '{author,id}' = $7::text
   AND source_message.content #>> '{author,id}' = $7::text
   AND sb.created_by::text = $7::text
   AND sb.skill_id = $1
   AND sb.team_id = $2
   AND sb.enabled = TRUE
   AND sb.version_id = $3
   AND (
     s.created_by::text = $7::text
     OR (s.owner_team_id = $2 AND s.visibility <> 'private')
     OR s.visibility IN ('public', 'community')
   )
 LIMIT 1`;

const PROMPT_MANUAL_SKILL_PROJECTION_TASK_SQL = `
/* prompt manual skill projection task */
SELECT project_id::text
  FROM tasks
 WHERE id = $1
 LIMIT 1`;

const LOAD_PROMPT_MANUAL_SKILL_PROJECTION_STATE_SQL = `
/* load task prompt manual skill projection state */
SELECT session.provider_options
  FROM agent_messages current_message
  JOIN agent_sessions current_session
    ON current_session.id = current_message.session_id
   AND current_session.task_id = $1
  JOIN agent_sessions session
    ON session.task_id = current_session.task_id
 WHERE current_message.id = $2
   AND current_message.role = 'user'
   AND current_message.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
 ORDER BY session.created_at ASC, session.id ASC`;

const STORE_PROMPT_MANUAL_SKILL_PROJECTION_STATE_SQL = `
/* store task prompt manual skill projection state */
UPDATE agent_sessions session
   SET provider_options = jsonb_set(
         COALESCE(session.provider_options, '{}'::jsonb),
         ARRAY[$2::text],
         $3::jsonb,
         TRUE
       ),
       updated_at = NOW()
 WHERE session.task_id = $1
 RETURNING session.id::text`;

const BOUND_NON_PROMPT_MANUAL_SKILL_SLUGS_SQL = `
/* bound non-prompt manual skill namespaces */
SELECT DISTINCT skill.slug
  FROM tasks task
  JOIN agent_messages current_message
    ON current_message.id = $2
   AND current_message.role = 'user'
   AND current_message.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
  JOIN agent_sessions current_session
    ON current_session.id = current_message.session_id
   AND current_session.task_id = task.id
  JOIN skill_bindings binding
    ON binding.team_id = task.team_id
   AND binding.enabled = TRUE
   AND (
     (binding.scope_type = 'team' AND binding.scope_id IS NULL AND binding.settings ->> 'mode' = 'always_on'
      AND NOT ${marketplaceTalentChatOtherAuthorSql("task.id", "current_message.content #>> '{author,id}'")})
     OR (
       binding.scope_type = 'user'
       AND binding.scope_id::text = current_message.content #>> '{author,id}'
       AND binding.created_by::text = current_message.content #>> '{author,id}'
     )
     OR (binding.scope_type = 'project' AND binding.scope_id = task.project_id AND binding.settings ->> 'mode' = 'always_on')
     OR (binding.scope_type = 'task' AND binding.scope_id = task.id)
   )
  JOIN skills skill
    ON skill.id = binding.skill_id
   AND skill.source_kind = 'manual'
   AND skill.kind = 'skill'
   AND skill.status = 'active'
 WHERE task.id = $1
 ORDER BY skill.slug ASC`;

const FROZEN_NON_PROMPT_MANUAL_SKILL_SQL = `
SELECT skill.slug,
       skill.source_kind,
       COALESCE(binding.version_id, skill.latest_version_id)::text AS version_id,
       version.manifest
  FROM tasks task
  JOIN agent_messages current_message
    ON current_message.id = $5
   AND current_message.role = 'user'
   AND current_message.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
  JOIN agent_sessions current_session
    ON current_session.id = current_message.session_id
   AND current_session.task_id = task.id
  JOIN skill_bindings binding
    ON binding.skill_id = $1
   AND binding.team_id = $2
   AND binding.team_id = task.team_id
   AND binding.enabled = TRUE
  JOIN skills skill
    ON skill.id = binding.skill_id
   AND skill.status = 'active'
   AND skill.source_kind = 'manual'
   AND skill.kind = 'skill'
  JOIN skill_versions version
    ON version.id = COALESCE(binding.version_id, skill.latest_version_id)
   AND version.skill_id = skill.id
 WHERE task.id = $4
   AND current_message.content #>> '{author,id}' = $6::text
   AND COALESCE(binding.version_id, skill.latest_version_id) = $3
   AND (
     ($7::text = 'task_pinned' AND binding.scope_type = 'task' AND binding.scope_id = task.id)
     OR (
       $7::text = 'user_always_on'
       AND binding.scope_type = 'user'
       AND binding.scope_id::text = $6::text
       AND binding.created_by::text = $6::text
     )
     OR (
       $7::text = 'project_always_on'
       AND binding.scope_type = 'project'
       AND binding.scope_id = task.project_id
       AND binding.settings ->> 'mode' = 'always_on'
     )
     OR (
       $7::text = 'team_always_on'
       AND binding.scope_type = 'team'
       AND binding.scope_id IS NULL
       AND binding.settings ->> 'mode' = 'always_on'
       AND NOT ${marketplaceTalentChatOtherAuthorSql("task.id", "$6::text")}
     )
   )
   AND (
     skill.created_by::text = $6::text
     OR (skill.owner_team_id = task.team_id AND skill.visibility <> 'private')
     OR skill.visibility IN ('public', 'community')
   )
 LIMIT 1`;

export const PROMPT_MANUAL_SKILL_PROJECTION_KEY = "runtime_manual_skill_projection_v1";
const PROMPT_MANUAL_SKILL_PROJECTION_VERSION = 1;
const MAX_PROMPT_MANUAL_SKILL_PROJECTION_SLUGS = 256;
const PROMPT_MANUAL_SKILL_PROJECTION_LOCK_WAIT_MS = 30_000;
const PROMPT_MANUAL_SKILL_PROJECTION_LOCK_POLL_MS = 100;
const PROVIDER_SKILL_TREE_DIRS = [".claude", ".codex", ".opencode"] as const;

const AVAILABLE_MANUAL_SKILL_ACTOR_SQL = `
SELECT t.team_id::text,
       t.project_id::text,
       am.content #>> '{author,id}' AS actor_user_id
  FROM tasks t
  JOIN agent_sessions session
    ON session.id = $2
   AND session.task_id = t.id
  LEFT JOIN agent_messages am
    ON am.id = $3
   AND am.session_id = session.id
   AND am.role = 'user'
   AND am.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
 WHERE t.id = $1
 LIMIT 1`;

const AVAILABLE_MANUAL_SKILLS_SQL = `
SELECT *
  FROM (
    SELECT DISTINCT ON (s.id)
           s.id::text,
           s.slug,
           s.name,
           s.visibility,
           s.status,
           s.owner_team_id::text,
           s.created_by::text,
           COALESCE(sb.version_id, s.latest_version_id)::text AS version_id,
           sv.version_label,
           sv.manifest
      FROM skill_bindings sb
      JOIN skills s ON s.id = sb.skill_id
      LEFT JOIN skill_versions sv
        ON sv.id = COALESCE(sb.version_id, s.latest_version_id)
       AND sv.skill_id = s.id
     WHERE sb.team_id = $2::uuid
       AND sb.enabled = TRUE
       AND sb.settings->>'mode' = 'available'
       AND s.source_kind = 'manual'
       AND s.kind = 'skill'
       AND s.status = 'active'
       AND (
         (sb.scope_type = 'team' AND sb.scope_id IS NULL)
         OR (sb.scope_type = 'user' AND sb.scope_id = $1::uuid AND sb.created_by = $1::uuid)
         OR ($3::uuid IS NOT NULL AND sb.scope_type = 'project' AND sb.scope_id = $3::uuid)
       )
       AND (
         s.created_by = $1::uuid
         OR (s.owner_team_id = $2::uuid AND s.visibility <> 'private')
         OR s.visibility IN ('public', 'community')
       )
     ORDER BY s.id,
              CASE sb.scope_type WHEN 'project' THEN 2 WHEN 'user' THEN 2 WHEN 'team' THEN 1 ELSE 0 END DESC,
              sb.created_at ASC
  ) available
 ORDER BY name ASC, slug ASC
 LIMIT 51`;

export const STUDIO_SAVED_SKILL_CATALOG_SLUG = "studio-saved-skill-catalog";
/**
 * Each catalog entry's files live in this dot-directory below `<slug>/`. The
 * catalog sits inside each provider's skills tree, and thin and classic Codex
 * run with `$CODEX_HOME/skills` = the capability root's `.codex/skills`, which
 * Codex scans recursively. Without the dot-directory Codex parsed every saved
 * handbook as a native skill: one without YAML frontmatter logged "failed to
 * load skill" on every turn, and one with frontmatter was advertised for
 * auto-use, breaking the catalog's discoverability-only contract (see
 * `appendSavedSkillCatalogContext`).
 *
 * Verified to skip dot-directories: Codex 0.160 (pinned; real-CLI test) and
 * OpenCode's config-dir skill scan. Not covered: OpenCode also scans every
 * `SKILL.md` below `.claude/skills` and `.agents/skills`, dot entries included,
 * from cwd upward and in $HOME, so an OpenCode host turn in task mode can still
 * see the `.claude` catalog copy (pre-existing; Vercel OpenCode seeds only
 * `.opencode`).
 * Claude Code's scan is unverified.
 */
const SAVED_SKILL_CATALOG_ENTRY_DIR = ".skill";
const AVAILABLE_MANUAL_SKILL_LIMIT = 50;
const AVAILABLE_MANUAL_SKILL_TOTAL_BYTES = 8 * 1024 * 1024;
const AVAILABLE_MANUAL_SKILL_TOTAL_FILE_LIMIT = 1_600;
const MISSING_SAVED_SKILL_REASON = "saved skill has no SKILL.md";
const OVERSIZED_SAVED_SKILL_REASON = "saved skill is too large to load in this turn";
const TOO_MANY_SAVED_SKILL_FILES_REASON = "saved skill has too many files to load in this turn";
const INVALID_SAVED_SKILL_REASON = "saved skill manifest is invalid";

export type SavedSkillCatalogStatus = "ready" | "unavailable";

export interface AvailableManualSkillCatalogResult {
  readonly status: SavedSkillCatalogStatus;
  readonly entryCount: number;
  readonly truncated: boolean;
}

export class PromptSkillHandbookMissingError extends WorkerError {
  constructor(
    readonly slug: string,
    readonly versionId: string,
  ) {
    super(`Selected skill "${slug}" is missing SKILL.md at version ${versionId}`, "PROMPT_SKILL_HANDBOOK_MISSING", 500);
    this.name = "PromptSkillHandbookMissingError";
  }
}

export class PromptSkillFrozenSnapshotMissingError extends WorkerError {
  constructor(
    readonly slug: string,
    readonly versionId: string | null,
  ) {
    super(
      versionId
        ? `Selected skill "${slug}" is missing a frozen prompt snapshot at version ${versionId}`
        : `Selected skill "${slug}" is missing a frozen prompt snapshot`,
      "PROMPT_SKILL_FROZEN_SNAPSHOT_MISSING",
      500,
    );
    this.name = "PromptSkillFrozenSnapshotMissingError";
  }
}

export class PromptSkillManifestInvalidError extends WorkerError {
  constructor(
    readonly slug: string,
    readonly versionId: string,
    readonly reason: "invalid" | "too_large" | "too_many_files",
  ) {
    super(
      `Selected skill "${slug}" has an invalid frozen manifest at version ${versionId}`,
      "PROMPT_SKILL_MANIFEST_INVALID",
      500,
    );
    this.name = "PromptSkillManifestInvalidError";
  }
}

export class SavedSkillCatalogHostCleanupError extends WorkerError {
  constructor(cause?: unknown) {
    super("Saved skill catalog host cleanup could not be proven", "SAVED_SKILL_CATALOG_HOST_CLEANUP_FAILED", 500);
    this.name = "SavedSkillCatalogHostCleanupError";
    if (cause !== undefined) this.cause = cause;
  }
}

export class PromptSkillHostCleanupError extends WorkerError {
  constructor(cause?: unknown) {
    super("Selected skill host cleanup could not be proven", "PROMPT_SKILL_HOST_CLEANUP_FAILED", 500);
    this.name = "PromptSkillHostCleanupError";
    if (cause !== undefined) this.cause = cause;
  }
}

export type RuntimeManualSkillMaterializationInput = {
  readonly pool: PgPool;
  readonly cwdPath: string;
  readonly taskId: string;
  readonly messageId: string;
  readonly bindings: readonly ResolvedRuntimeSkillBinding[];
  readonly chatContextRoot?: string | null;
};

type PromptManualSkillProjectionLease = {
  readonly release: () => Promise<void>;
};

type RuntimeManualSkillMaterializationDeps = {
  readonly writeSkillFiles?: typeof writeWorkspaceSkillFiles;
  readonly acquireProjectionLease?: (pool: PgPool, taskId: string) => Promise<PromptManualSkillProjectionLease>;
};

type FrozenPromptSkillRow = {
  readonly slug: string;
  readonly source_kind: string;
  readonly version_id: string;
  readonly manifest: unknown;
};

type PromptManualSkillProjectionTaskRow = {
  readonly project_id: string | null;
};

type PromptManualSkillProjectionRootKind = "context" | "legacy_task";

type PromptManualSkillProjectionState = {
  readonly version: typeof PROMPT_MANUAL_SKILL_PROJECTION_VERSION;
  readonly revision: number;
  readonly roots: Record<PromptManualSkillProjectionRootKind, readonly string[]>;
};

type PromptManualSkillProjectionStateRow = {
  readonly provider_options: unknown;
};

type BoundNonPromptManualSkillSlugRow = {
  readonly slug: string;
};

type AvailableSkillActorRow = {
  readonly team_id: string | null;
  readonly project_id: string | null;
  readonly actor_user_id: string | null;
};

type AvailableManualSkillRow = {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly visibility: string;
  readonly status: string;
  readonly owner_team_id: string | null;
  readonly created_by: string | null;
  readonly version_id: string | null;
  readonly version_label: string | null;
  readonly manifest: unknown;
};

type AvailableManualSkillCatalogEntry = {
  readonly name: string;
  readonly slug: string;
  readonly version_id: string | null;
  readonly version_label: string | null;
  readonly handbook_path?: string;
  readonly status: "ready" | "unavailable";
  readonly reason?: string;
};

function emptyPromptManualSkillProjectionState(): PromptManualSkillProjectionState {
  return {
    version: PROMPT_MANUAL_SKILL_PROJECTION_VERSION,
    revision: 0,
    roots: { context: [], legacy_task: [] },
  };
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string") {
    try {
      return parseJsonObject(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

function parsePromptManualSkillProjectionState(raw: unknown): PromptManualSkillProjectionState | null {
  const value = parseJsonObject(raw);
  if (!value || value.version !== PROMPT_MANUAL_SKILL_PROJECTION_VERSION) return null;
  if (Object.keys(value).some((key) => key !== "version" && key !== "revision" && key !== "roots")) return null;
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1) return null;
  const rawRoots = parseJsonObject(value.roots);
  if (!rawRoots || Object.keys(rawRoots).some((key) => key !== "context" && key !== "legacy_task")) return null;

  const roots = {} as Record<PromptManualSkillProjectionRootKind, readonly string[]>;
  for (const rootKind of ["context", "legacy_task"] as const) {
    const rawSlugs = rawRoots[rootKind];
    if (!Array.isArray(rawSlugs) || rawSlugs.length > MAX_PROMPT_MANUAL_SKILL_PROJECTION_SLUGS) return null;
    const slugs = rawSlugs.filter((slug): slug is string => typeof slug === "string");
    if (slugs.length !== rawSlugs.length || slugs.some((slug) => safeSkillSlug(slug) !== slug)) return null;
    const canonical = [...new Set(slugs)].sort();
    if (canonical.length !== slugs.length || canonical.some((slug, index) => slug !== slugs[index])) return null;
    roots[rootKind] = canonical;
  }
  return { version: PROMPT_MANUAL_SKILL_PROJECTION_VERSION, revision: value.revision as number, roots };
}

function promptManualSkillProjectionOption(rawProviderOptions: unknown): unknown {
  return parseJsonObject(rawProviderOptions)?.[PROMPT_MANUAL_SKILL_PROJECTION_KEY];
}

function selectPromptManualSkillProjectionState(
  rows: readonly PromptManualSkillProjectionStateRow[],
): PromptManualSkillProjectionState {
  if (rows.length === 0) throw new Error("current prompt skill projection message is missing");
  const present = rows
    .map((row) => promptManualSkillProjectionOption(row.provider_options))
    .filter((raw) => raw !== undefined && raw !== null);
  if (present.length === 0) return emptyPromptManualSkillProjectionState();

  const parsed = present.map(parsePromptManualSkillProjectionState);
  if (parsed.some((state) => state === null)) throw new Error("prompt skill projection state is malformed");
  const highestRevision = Math.max(...parsed.map((state) => state?.revision ?? 0));
  const highest = parsed.filter((state) => state?.revision === highestRevision);
  const canonical = new Set(highest.map((state) => JSON.stringify(state)));
  if (canonical.size !== 1) throw new Error("prompt skill projection state is inconsistent across task sessions");
  return highest[0] as PromptManualSkillProjectionState;
}

async function loadPromptManualSkillProjectionState(
  pool: PgPool,
  taskId: string,
  messageId: string,
): Promise<PromptManualSkillProjectionState> {
  const result = await pool.query<PromptManualSkillProjectionStateRow>(LOAD_PROMPT_MANUAL_SKILL_PROJECTION_STATE_SQL, [
    taskId,
    messageId,
  ]);
  return selectPromptManualSkillProjectionState(result.rows);
}

async function storePromptManualSkillProjectionState(
  pool: PgPool,
  taskId: string,
  messageId: string,
  expectedState: PromptManualSkillProjectionState,
  desiredState: PromptManualSkillProjectionState,
): Promise<PromptManualSkillProjectionState> {
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    const task = await client.query<{ id: string }>(
      `/* lock prompt manual skill projection task */
       SELECT id FROM tasks WHERE id = $1 FOR UPDATE`,
      [taskId],
    );
    if (!task.rows[0]) throw new Error("prompt skill projection task disappeared before state write");
    const sessions = await client.query<PromptManualSkillProjectionStateRow & { id: string }>(
      `/* lock prompt manual skill projection sessions */
       SELECT id::text, provider_options
         FROM agent_sessions
        WHERE task_id = $1
        ORDER BY created_at ASC, id ASC
        FOR UPDATE`,
      [taskId],
    );
    const currentMessage = await client.query<{ id: string }>(
      `/* validate prompt manual skill projection message */
       SELECT current_message.id::text
         FROM agent_messages current_message
         JOIN agent_sessions current_session
           ON current_session.id = current_message.session_id
          AND current_session.task_id = $1
        WHERE current_message.id = $2
          AND current_message.role = 'user'
          AND current_message.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
        LIMIT 1`,
      [taskId, messageId],
    );
    if (!currentMessage.rows[0]) throw new Error("current prompt skill projection message disappeared");
    const selected = selectPromptManualSkillProjectionState(sessions.rows);
    if (JSON.stringify(selected) !== JSON.stringify(expectedState)) {
      throw new Error("prompt skill projection state changed concurrently");
    }
    const next = parsePromptManualSkillProjectionState({
      ...desiredState,
      version: PROMPT_MANUAL_SKILL_PROJECTION_VERSION,
      revision: expectedState.revision + 1,
    });
    if (!next) throw new Error("prompt skill projection state write is invalid");
    const stored = await client.query<{ id: string }>(STORE_PROMPT_MANUAL_SKILL_PROJECTION_STATE_SQL, [
      taskId,
      PROMPT_MANUAL_SKILL_PROJECTION_KEY,
      JSON.stringify(next),
    ]);
    if (stored.rows.length !== sessions.rows.length || stored.rows.length === 0) {
      throw new Error("prompt skill projection state was not persisted to every task session");
    }
    await client.query("COMMIT");
    committed = true;
    return next;
  } catch (error) {
    if (!committed) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function withPromptManualSkillProjectionRoot(
  state: PromptManualSkillProjectionState,
  rootKind: PromptManualSkillProjectionRootKind,
  slugs: Iterable<string>,
): PromptManualSkillProjectionState {
  const canonical = [...new Set(slugs)].sort();
  return {
    version: PROMPT_MANUAL_SKILL_PROJECTION_VERSION,
    revision: state.revision,
    roots: {
      ...state.roots,
      [rootKind]: canonical,
    },
  };
}

function handbookFilesOrThrow(slug: string, versionId: string, manifest: unknown): readonly ManualSkillManifestFile[] {
  const parsed = parseManualSkillManifestFiles(manifest);
  const files = parsed.files;
  if (!parsed.valid) {
    throw new PromptSkillManifestInvalidError(slug, versionId, parsed.failure ?? "invalid");
  }
  if (!parsed.handbook) {
    throw new PromptSkillHandbookMissingError(slug, versionId);
  }
  return files;
}

async function inspectPromptSkillProjectionRoot(rootPath: string, slug: string): Promise<boolean> {
  const confinedSlug = safeSkillSlug(slug);
  if (!confinedSlug) throw new Error(`invalid selected skill slug ${slug}`);
  const root = resolve(rootPath);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("prompt skill projection root is unsafe");

  let nonempty = false;
  for (const providerDir of PROVIDER_SKILL_TREE_DIRS) {
    let current = root;
    let absent = false;
    for (const segment of [providerDir, "skills", confinedSlug]) {
      current = join(current, segment);
      try {
        const stat = await lstat(current);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          throw new Error("prompt skill projection path is not a real directory");
        }
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
          absent = true;
          break;
        }
        throw error;
      }
    }
    if (!absent && (await readdir(current)).length > 0) nonempty = true;
  }
  return nonempty;
}

async function loadFrozenPromptManualSkill(
  pool: PgPool,
  binding: ResolvedRuntimeSkillBinding,
  sourceMessageId: string,
  currentMessageId: string,
  taskId: string,
): Promise<FrozenPromptSkillRow> {
  if (!binding.versionId || !binding.userId) {
    throw new PromptSkillFrozenSnapshotMissingError(binding.slug, null);
  }
  const result = await pool.query<FrozenPromptSkillRow>(FROZEN_PROMPT_MANUAL_SKILL_SQL, [
    binding.skillId,
    binding.teamId,
    binding.versionId,
    sourceMessageId,
    currentMessageId,
    taskId,
    binding.userId,
  ]);
  const row = result.rows[0];
  if (!row || row.source_kind !== "manual" || !row.version_id || !parseManualSkillManifestObject(row.manifest)) {
    throw new PromptSkillFrozenSnapshotMissingError(binding.slug, binding.versionId);
  }
  return row;
}

async function loadBoundNonPromptManualSkillSlugs(
  pool: PgPool,
  taskId: string,
  messageId: string,
): Promise<Set<string>> {
  const result = await pool.query<BoundNonPromptManualSkillSlugRow>(BOUND_NON_PROMPT_MANUAL_SKILL_SLUGS_SQL, [
    taskId,
    messageId,
  ]);
  const slugs = new Set<string>();
  for (const row of result.rows) {
    if (safeSkillSlug(row.slug) !== row.slug) throw new Error("bound manual skill namespace is invalid");
    slugs.add(row.slug);
  }
  return slugs;
}

async function loadFrozenNonPromptManualSkill(
  pool: PgPool,
  binding: ResolvedRuntimeSkillBinding,
  currentMessageId: string,
  taskId: string,
): Promise<FrozenPromptSkillRow> {
  if (!binding.versionId || !binding.userId || binding.sourceScope === "prompt_slash") {
    throw new PromptSkillFrozenSnapshotMissingError(binding.slug, binding.versionId);
  }
  const result = await pool.query<FrozenPromptSkillRow>(FROZEN_NON_PROMPT_MANUAL_SKILL_SQL, [
    binding.skillId,
    binding.teamId,
    binding.versionId,
    taskId,
    currentMessageId,
    binding.userId,
    binding.sourceScope,
  ]);
  const row = result.rows[0];
  if (
    !row ||
    row.source_kind !== "manual" ||
    row.version_id !== binding.versionId ||
    !parseManualSkillManifestObject(row.manifest)
  ) {
    throw new PromptSkillFrozenSnapshotMissingError(binding.slug, binding.versionId);
  }
  return row;
}

async function acquirePromptManualSkillProjectionLease(
  pool: PgPool,
  taskId: string,
): Promise<PromptManualSkillProjectionLease> {
  const client = await pool.connect();
  const key = `runtime-manual-skill-projection:${taskId}`;
  const deadlineAt = Date.now() + PROMPT_MANUAL_SKILL_PROJECTION_LOCK_WAIT_MS;
  let acquired = false;
  let released = false;
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    if (!acquired) {
      client.release();
      return;
    }
    try {
      const result = await client.query<{ unlocked: boolean }>(
        `/* release prompt manual skill projection lock */
         SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked`,
        [key],
      );
      if (result.rows[0]?.unlocked !== true) {
        client.release(true);
        return;
      }
      client.release();
    } catch {
      // Advisory locks are session-scoped. Destroy an uncertain connection
      // so PostgreSQL releases the lock instead of returning it to the pool.
      client.release(true);
    }
  };

  try {
    while (true) {
      const result = await client.query<{ acquired: boolean }>(
        `/* acquire prompt manual skill projection lock */
         SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired`,
        [key],
      );
      acquired = result.rows[0]?.acquired === true;
      if (acquired) return { release };

      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        await release();
        throw new Error("prompt manual skill projection lock wait limit reached");
      }
      await Bun.sleep(Math.min(PROMPT_MANUAL_SKILL_PROJECTION_LOCK_POLL_MS, remainingMs));
    }
  } catch (error) {
    if (!released) {
      // A failed lock query leaves ownership uncertain. Destroy that DB
      // session so a lock cannot survive hidden in the pool.
      client.release(true);
      released = true;
    }
    throw error;
  }
}

export async function materializeRuntimeManualSkills(
  input: RuntimeManualSkillMaterializationInput,
  deps?: RuntimeManualSkillMaterializationDeps,
): Promise<void> {
  const acquireProjectionLease = deps?.acquireProjectionLease ?? acquirePromptManualSkillProjectionLease;
  const lease = await acquireProjectionLease(input.pool, input.taskId);
  try {
    await materializeRuntimeManualSkillsWithLease(input, deps);
  } finally {
    await lease.release();
  }
}

async function materializeRuntimeManualSkillsWithLease(
  input: RuntimeManualSkillMaterializationInput,
  deps?: RuntimeManualSkillMaterializationDeps,
): Promise<void> {
  const writeSkillFiles = deps?.writeSkillFiles ?? writeWorkspaceSkillFiles;
  let chatContextRoot: string | null = null;
  let rootKind: PromptManualSkillProjectionRootKind;
  let projectionState: PromptManualSkillProjectionState;
  let ownedSlugs: Set<string>;
  let boundNonPromptSlugs: Set<string>;
  const activeManualBindings = input.bindings.filter((binding) => binding.sourceKind === "manual");
  try {
    const skillIdBySlug = new Map<string, string>();
    for (const binding of activeManualBindings) {
      if (binding.slug === STUDIO_SAVED_SKILL_CATALOG_SLUG) {
        throw new Error(`manual skill claims reserved provider namespace: ${binding.slug}`);
      }
      const existingSkillId = skillIdBySlug.get(binding.slug);
      if (existingSkillId && existingSkillId !== binding.skillId) {
        throw new Error(`multiple manual skills claim provider namespace: ${binding.slug}`);
      }
      skillIdBySlug.set(binding.slug, binding.skillId);
    }

    const taskResult = await input.pool.query<PromptManualSkillProjectionTaskRow>(
      PROMPT_MANUAL_SKILL_PROJECTION_TASK_SQL,
      [input.taskId],
    );
    const task = taskResult.rows[0];
    if (!task) throw new Error("prompt skill projection task is missing");
    const workspaceMode = task.project_id
      ? resolveClaimedWorkspaceMode(input.taskId, task.project_id, input.cwdPath)
      : "task";
    const resolvedChatContextRoot =
      input.chatContextRoot !== undefined
        ? input.chatContextRoot
        : await resolveExistingChatContextForTaskWorkspace(input.pool, input.taskId, input.cwdPath);
    if (workspaceMode === "project") {
      if (!resolvedChatContextRoot) throw new Error("project prompt skills require a private chat context");
      chatContextRoot = resolvedChatContextRoot;
      rootKind = "context";
    } else {
      rootKind = "legacy_task";
    }

    projectionState = await loadPromptManualSkillProjectionState(input.pool, input.taskId, input.messageId);
    ownedSlugs = new Set(projectionState.roots[rootKind]);
    boundNonPromptSlugs = await loadBoundNonPromptManualSkillSlugs(input.pool, input.taskId, input.messageId);
    const candidateSlugs = new Set([
      ...ownedSlugs,
      ...boundNonPromptSlugs,
      ...activeManualBindings.map((binding) => binding.slug),
    ]);
    const targetRoot = chatContextRoot ?? input.cwdPath;
    for (const slug of candidateSlugs) {
      const nonempty = await inspectPromptSkillProjectionRoot(targetRoot, slug);
      if (nonempty && !ownedSlugs.has(slug) && !boundNonPromptSlugs.has(slug)) {
        throw new Error(`existing selected skill tree is not control-plane owned: ${slug}`);
      }
    }
  } catch (error) {
    throw new PromptSkillHostCleanupError(error);
  }

  const pending: Array<{ slug: string; versionId: string; files: readonly ManualSkillManifestFile[] }> = [];
  for (const binding of activeManualBindings) {
    const row =
      binding.sourceScope === "prompt_slash"
        ? await loadFrozenPromptManualSkill(
            input.pool,
            binding,
            binding.sourceScopeId ?? input.messageId,
            input.messageId,
            input.taskId,
          )
        : await loadFrozenNonPromptManualSkill(input.pool, binding, input.messageId, input.taskId);
    pending.push({
      slug: row.slug,
      versionId: row.version_id,
      files: handbookFilesOrThrow(row.slug, row.version_id, row.manifest),
    });
  }

  try {
    const activeSlugs = new Set(pending.map((skill) => skill.slug));
    const cleanupSlugs = new Set([...ownedSlugs, ...boundNonPromptSlugs, ...activeSlugs]);
    const preparedState = withPromptManualSkillProjectionRoot(projectionState, rootKind, cleanupSlugs);
    const committedState = withPromptManualSkillProjectionRoot(projectionState, rootKind, activeSlugs);
    if (cleanupSlugs.size === 0) {
      if (JSON.stringify(committedState) !== JSON.stringify(projectionState)) {
        await storePromptManualSkillProjectionState(
          input.pool,
          input.taskId,
          input.messageId,
          projectionState,
          committedState,
        );
      }
      return;
    }
    const persistedPreparedState = await storePromptManualSkillProjectionState(
      input.pool,
      input.taskId,
      input.messageId,
      projectionState,
      preparedState,
    );

    for (const slug of cleanupSlugs) {
      const cleared = await writeSkillFiles({
        cwdPath: input.cwdPath,
        chatContextRoot,
        slug,
        files: [],
      });
      if (cleared.confinedSlug !== slug || cleared.skippedFilePaths.length > 0) {
        throw new Error(`selected skill namespace cleanup was incomplete for ${slug}`);
      }
    }

    for (const skill of pending) {
      const written = await writeSkillFiles({
        cwdPath: input.cwdPath,
        chatContextRoot,
        slug: skill.slug,
        files: skill.files,
      });
      if (written.confinedSlug !== skill.slug || written.skippedFilePaths.length > 0) {
        throw new PromptSkillHandbookMissingError(skill.slug, skill.versionId);
      }
    }

    await storePromptManualSkillProjectionState(
      input.pool,
      input.taskId,
      input.messageId,
      persistedPreparedState,
      committedState,
    );
  } catch (error) {
    if (
      error instanceof PromptSkillFrozenSnapshotMissingError ||
      error instanceof PromptSkillHandbookMissingError ||
      error instanceof PromptSkillManifestInvalidError
    ) {
      throw error;
    }
    throw new PromptSkillHostCleanupError(error);
  }
}

export async function materializeAvailableRuntimeManualSkills(
  input: Omit<RuntimeManualSkillMaterializationInput, "bindings"> & {
    readonly sessionId: string;
  },
): Promise<AvailableManualSkillCatalogResult> {
  let chatContextRoot: string | null | undefined;
  const clearHostCatalog = async (): Promise<void> => {
    const cleared = await writeWorkspaceSkillFiles({
      cwdPath: input.cwdPath,
      chatContextRoot,
      slug: STUDIO_SAVED_SKILL_CATALOG_SLUG,
      files: [],
    });
    if (cleared.confinedSlug === null || cleared.skippedFilePaths.length > 0) {
      throw new Error("saved skill catalog namespace cleanup was incomplete");
    }
  };
  try {
    chatContextRoot =
      input.chatContextRoot !== undefined
        ? input.chatContextRoot
        : await resolveExistingChatContextForTaskWorkspace(input.pool, input.taskId, input.cwdPath);
    // Clear the server-reserved namespace before any authorization query that
    // can fail. A failed or authorless turn must not inherit the prior actor's
    // private catalog on either host execution or a later sandbox seed.
    await clearHostCatalog();
  } catch (error) {
    throw new SavedSkillCatalogHostCleanupError(error);
  }
  const actorResult = await input.pool.query<AvailableSkillActorRow>(AVAILABLE_MANUAL_SKILL_ACTOR_SQL, [
    input.taskId,
    input.sessionId,
    input.messageId,
  ]);
  const actor = actorResult.rows[0];
  if (!actor?.team_id || !actor.actor_user_id) {
    return { status: "unavailable", entryCount: 0, truncated: false };
  }

  // Project chats share their project tree. Discoverable private Skills may be
  // copied only into the server-derived chat-private context, never that tree.
  if (actor.project_id && !chatContextRoot) {
    return { status: "unavailable", entryCount: 0, truncated: false };
  }

  const availableResult = await input.pool.query<AvailableManualSkillRow>(AVAILABLE_MANUAL_SKILLS_SQL, [
    actor.actor_user_id,
    actor.team_id,
    actor.project_id,
  ]);
  const readableRows = availableResult.rows.filter((row) =>
    canReadSkill(row, {
      userId: actor.actor_user_id as string,
      teamId: actor.team_id,
    }),
  );
  const truncated = readableRows.length > AVAILABLE_MANUAL_SKILL_LIMIT;
  const rows = readableRows.slice(0, AVAILABLE_MANUAL_SKILL_LIMIT);
  const catalogEntries: AvailableManualSkillCatalogEntry[] = [];
  const catalogFiles: ManualSkillManifestFile[] = [];
  let totalBytes = 0;

  for (const row of rows) {
    const confinedSlug = safeSkillSlug(row.slug);
    const parsedManifest = parseManualSkillManifestFiles(row.manifest);
    const files = parsedManifest.files;
    const handbook = files.find((file) => file.path === "SKILL.md" && file.content.trim().length > 0);
    const skillBytes = files.reduce((total, file) => total + Buffer.byteLength(file.content), 0);
    if (!confinedSlug || !row.version_id || !parsedManifest.valid || !handbook) {
      const reason =
        parsedManifest.failure === "too_large"
          ? OVERSIZED_SAVED_SKILL_REASON
          : parsedManifest.failure === "too_many_files"
            ? TOO_MANY_SAVED_SKILL_FILES_REASON
            : parsedManifest.valid
              ? MISSING_SAVED_SKILL_REASON
              : INVALID_SAVED_SKILL_REASON;
      catalogEntries.push({
        name: row.name,
        slug: row.slug,
        version_id: row.version_id,
        version_label: row.version_label,
        status: "unavailable",
        reason,
      });
      continue;
    }
    if (totalBytes + skillBytes > AVAILABLE_MANUAL_SKILL_TOTAL_BYTES) {
      catalogEntries.push({
        name: row.name,
        slug: row.slug,
        version_id: row.version_id,
        version_label: row.version_label,
        status: "unavailable",
        reason: OVERSIZED_SAVED_SKILL_REASON,
      });
      continue;
    }
    if (catalogFiles.length + files.length + 1 > AVAILABLE_MANUAL_SKILL_TOTAL_FILE_LIMIT) {
      catalogEntries.push({
        name: row.name,
        slug: row.slug,
        version_id: row.version_id,
        version_label: row.version_label,
        status: "unavailable",
        reason: TOO_MANY_SAVED_SKILL_FILES_REASON,
      });
      continue;
    }

    totalBytes += skillBytes;
    for (const file of files) {
      catalogFiles.push({
        path: `${confinedSlug}/${SAVED_SKILL_CATALOG_ENTRY_DIR}/${file.path}`,
        content: file.content,
      });
    }
    catalogEntries.push({
      name: row.name,
      slug: confinedSlug,
      version_id: row.version_id,
      version_label: row.version_label,
      handbook_path: `${confinedSlug}/${SAVED_SKILL_CATALOG_ENTRY_DIR}/SKILL.md`,
      status: "ready",
    });
  }

  catalogFiles.unshift({
    path: "catalog.json",
    content: JSON.stringify({ truncated, skills: catalogEntries }, null, 2),
  });
  let written: Awaited<ReturnType<typeof writeWorkspaceSkillFiles>>;
  try {
    written = await writeWorkspaceSkillFiles({
      cwdPath: input.cwdPath,
      chatContextRoot,
      slug: STUDIO_SAVED_SKILL_CATALOG_SLUG,
      files: catalogFiles,
    });
  } catch {
    try {
      await clearHostCatalog();
    } catch (cleanupError) {
      throw new SavedSkillCatalogHostCleanupError(cleanupError);
    }
    return { status: "unavailable", entryCount: 0, truncated };
  }
  if (written.confinedSlug === null || written.skippedFilePaths.includes("catalog.json")) {
    try {
      await clearHostCatalog();
    } catch (cleanupError) {
      throw new SavedSkillCatalogHostCleanupError(cleanupError);
    }
    return { status: "unavailable", entryCount: 0, truncated };
  }
  return { status: "ready", entryCount: catalogEntries.length, truncated };
}
