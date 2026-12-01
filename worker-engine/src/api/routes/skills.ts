/**
 * Skills directory route handlers.
 *
 * Cataloged system skills can be browsed, previewed, liked, and enabled for a
 * project so project chats can opt into selected runtime skills.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { SKILL_HANDBOOKS } from "@/agent/capabilities/metadata.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { accessRoleAllows, resolveProjectAccess } from "@/projects/collaboration.ts";
import { ForbiddenError, isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { parseManualSkillManifestFiles } from "@/skills/manual-skill-manifest.ts";
import {
  createManualSkill,
  MANAGED_SKILL_SCOPES,
  USER_SETTABLE_PROMPT_VISIBILITIES,
  USER_SETTABLE_SKILL_VISIBILITIES,
  updateManualSkill,
} from "@/skills/manual-skills.ts";
import { canReadSkill } from "@/skills/skill-access.ts";
import { parseSkillBindingBody, parseSkillBindingScope, requireSkillScopeWrite } from "./skills-bindings.ts";
import { getPublicSkill, listPublicSkills, toPublicSkillWire } from "./skills-public-read.ts";

export { MANAGED_SKILL_SCOPES };

const SYSTEM_SKILL_SLUGS = new Set<string>(SKILL_HANDBOOKS);
const MANAGED_SKILL_SCOPES_SQL = MANAGED_SKILL_SCOPES.map((scope) => `'${scope}'`).join(", ");
const DEFAULT_SYSTEM_SKILLS_ROOT = resolve(import.meta.dir, "../../agent/capabilities/skills");
const UUID_OR_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const TEXT_FILE_REGEX = /\.(md|txt|json|ya?ml|ts|tsx|js|jsx|css|html)$/i;
const MAX_INLINE_FILE_BYTES = 200_000;

type SkillSort = "popular" | "most_used" | "recently_updated" | "new" | "created_by_me";
type SkillSourceKind = "system" | "manual" | "github";
type SkillVisibility = "private" | "team" | "public" | "community";
type SkillStatus = "draft" | "active" | "archived" | "quarantined";
type SkillKind = "skill" | "prompt";

const MAX_SKILL_NAME_LENGTH = 80;
const MAX_SKILL_DESCRIPTION_LENGTH = 500;
const MAX_SKILL_CONTENT_BYTES = 80_000;
const MAX_PROMPT_CONTENT_BYTES = 8 * 1024;
const MAX_SKILL_TAGS = 12;

interface SkillRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  long_description: string | null;
  kind: SkillKind;
  owner_team_id: string | null;
  created_by: string | null;
  visibility: SkillVisibility;
  category: string;
  tags: string[];
  source_kind: SkillSourceKind;
  source_url: string | null;
  source_repo: string | null;
  source_path: string | null;
  license: string | null;
  status: SkillStatus;
  latest_version_id: string | null;
  latest_version_label: string | null;
  validation_status: string | null;
  risk_level: string | null;
  file_count: number | null;
  size_bytes: string | number | null;
  source_commit_sha: string | null;
  likes_count: number;
  installs_count: number;
  runs_count: number;
  active_users_30d: number;
  last_used_at: string | null;
  liked_by_me: boolean;
  installed: boolean;
  created_at: string;
  updated_at: string;
  cover_url: string | null;
  cover_poster_url: string | null;
}

export interface SkillResponse {
  id: string;
  slug: string;
  name: string;
  description: string;
  long_description: string | null;
  kind: SkillKind;
  owner_team_id: string | null;
  created_by: string | null;
  visibility: SkillVisibility;
  category: string;
  tags: string[];
  source_kind: SkillSourceKind;
  source_url: string | null;
  source_repo: string | null;
  source_path: string | null;
  license: string | null;
  status: SkillStatus;
  latest_version_id: string | null;
  latest_version_label: string | null;
  validation_status: string | null;
  risk_level: string;
  file_count: number;
  size_bytes: number;
  source_commit_sha: string | null;
  likes_count: number;
  installs_count: number;
  runs_count: number;
  active_users_30d: number;
  last_used_at: string | null;
  liked_by_me: boolean;
  installed: boolean;
  created_at: string;
  updated_at: string;
  cover_url: string | null;
  cover_poster_url: string | null;
}

interface SkillFileResponse {
  path: string;
  size_bytes: number;
  content: string | null;
}

interface SkillBindingRow {
  id: string;
  skill_id: string;
  version_id: string | null;
  team_id: string;
  scope_type: "user" | "team" | "task" | "project";
  scope_id: string | null;
  enabled: boolean;
  priority: number;
  created_at: string;
}

export interface SkillBindingResponse {
  id: string;
  skill_id: string;
  version_id: string | null;
  team_id: string;
  scope_type: "user" | "team" | "task" | "project";
  scope_id: string | null;
  enabled: boolean;
  priority: number;
  created_at: string;
}

function installedBindingSql(
  scope?:
    | { type: "team"; idParamIndex?: never }
    | { type: "user"; idParamIndex?: never }
    | { type: "task" | "project"; idParamIndex: number },
): string {
  const scopeClause = !scope
    ? `AND (sb.scope_type IN ('team', 'project', 'task') OR (sb.scope_type = 'user' AND sb.scope_id = $2))`
    : scope.type === "team"
      ? "AND sb.scope_type = 'team' AND sb.scope_id IS NULL"
      : scope.type === "user"
        ? "AND sb.scope_type = 'user' AND sb.scope_id = $2"
        : scope.type === "project"
          ? `AND (
             (sb.scope_type = 'team' AND sb.scope_id IS NULL)
             OR (sb.scope_type = 'user' AND sb.scope_id = $2)
             OR (sb.scope_type = 'project' AND sb.scope_id = $${scope.idParamIndex})
           )`
          : `AND (
               (sb.scope_type = 'user' AND sb.scope_id = $2)
               OR (sb.scope_type = 'task' AND sb.scope_id = $${scope.idParamIndex})
             )`;
  return `EXISTS (
        SELECT 1
          FROM skill_bindings sb
         WHERE sb.skill_id = s.id
           AND sb.team_id = $1
           AND sb.enabled = TRUE
           ${scopeClause}
      )`;
}

function skillSelectSql(installedSql = installedBindingSql()): string {
  return `
    SELECT
      s.id::text,
      s.slug,
      s.name,
      s.description,
      s.long_description,
      s.kind,
      s.owner_team_id::text,
      s.created_by::text,
      s.visibility,
      s.category,
      s.tags,
      s.source_kind,
      s.source_url,
      s.source_repo,
      s.source_path,
      s.license,
      s.status,
      s.latest_version_id::text,
      sv.version_label AS latest_version_label,
      sv.validation_status,
      sv.risk_level,
      sv.file_count,
      sv.size_bytes,
      sv.source_commit_sha,
      COALESCE(st.likes_count, 0)::int AS likes_count,
      COALESCE(st.installs_count, 0)::int AS installs_count,
      COALESCE(st.runs_count, 0)::int AS runs_count,
      COALESCE((
        SELECT COUNT(DISTINCT sue.user_id)::int
          FROM skill_usage_events sue
         WHERE sue.skill_id = s.id
           AND sue.user_id IS NOT NULL
           AND sue.created_at >= now() - INTERVAL '30 days'
      ), 0) AS active_users_30d,
      st.last_used_at::text,
      (sl.user_id IS NOT NULL) AS liked_by_me,
      ${installedSql} AS installed,
      s.created_at::text,
      s.updated_at::text,
      s.cover_url,
      s.cover_poster_url
    FROM skills s
    LEFT JOIN skill_versions sv
      ON sv.id = s.latest_version_id
     AND sv.skill_id = s.id
    LEFT JOIN skill_stats st ON st.skill_id = s.id
    LEFT JOIN skill_likes sl ON sl.skill_id = s.id AND sl.user_id = $2
  `;
}

function scopedInstalledSql(url: URL, params: unknown[]): string {
  const scopeType = url.searchParams.get("scope_type");
  const scopeId = url.searchParams.get("scope_id");
  if (!scopeType && !scopeId) return installedBindingSql();
  if (scopeType === "team") return installedBindingSql({ type: "team" });
  if (scopeType === "user" && (!scopeId || scopeId === String(params[1]))) {
    return installedBindingSql({ type: "user" });
  }
  if ((scopeType !== "task" && scopeType !== "project") || typeof scopeId !== "string" || !isValidUUID(scopeId)) {
    throw new ValidationError(
      "scope_type=user|team|task|project and a valid scope_id are required for scoped skill state",
    );
  }
  params.push(scopeId);
  return installedBindingSql({ type: scopeType, idParamIndex: params.length });
}

/**
 * Team whose skills a scoped read sees: a project the caller can view uses the
 * project's team, the same team /agent/message validates prompt skills against.
 */
async function skillTeamIdForScope(pool: PgPool, url: URL, ctx: AuthContext): Promise<string | null> {
  const projectId = url.searchParams.get("scope_id");
  if (url.searchParams.get("scope_type") !== "project" || !projectId || !isValidUUID(projectId)) return ctx.teamId;
  const access = await resolveProjectAccess(pool, projectId, ctx);
  return access && accessRoleAllows(access.role, "view") ? access.teamId : ctx.teamId;
}

function normalizeSkillKey(pathname: string, suffix = ""): string {
  const pattern = suffix ? new RegExp(`^/skills/([^/]+)${suffix}$`) : /^\/skills\/([^/]+)$/;
  const key = pathname.match(pattern)?.[1];
  if (!key) throw new NotFoundError("skill", pathname);
  const decoded = decodeURIComponent(key);
  if (!UUID_OR_SLUG_REGEX.test(decoded)) {
    throw new ValidationError("Invalid skill id");
  }
  return decoded;
}

function toSkillResponse(row: SkillRow): SkillResponse {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    long_description: row.long_description,
    kind: row.kind,
    owner_team_id: row.owner_team_id,
    created_by: row.created_by,
    visibility: row.visibility,
    category: row.category,
    tags: row.tags ?? [],
    source_kind: row.source_kind,
    source_url: row.source_url,
    source_repo: row.source_repo,
    source_path: row.source_path,
    license: row.license,
    status: row.status,
    latest_version_id: row.latest_version_id,
    latest_version_label: row.latest_version_label,
    validation_status: row.validation_status,
    risk_level: row.risk_level ?? "low",
    file_count: row.file_count ?? 0,
    size_bytes: Number(row.size_bytes ?? 0),
    source_commit_sha: row.source_commit_sha,
    likes_count: row.likes_count,
    installs_count: row.installs_count,
    runs_count: row.runs_count,
    active_users_30d: row.active_users_30d,
    last_used_at: row.last_used_at,
    liked_by_me: row.liked_by_me,
    installed: row.installed,
    created_at: row.created_at,
    updated_at: row.updated_at,
    cover_url: row.cover_url,
    cover_poster_url: row.cover_poster_url,
  };
}

function toSkillBindingResponse(row: SkillBindingRow): SkillBindingResponse {
  return {
    id: row.id,
    skill_id: row.skill_id,
    version_id: row.version_id,
    team_id: row.team_id,
    scope_type: row.scope_type,
    scope_id: row.scope_id,
    enabled: row.enabled,
    priority: row.priority,
    created_at: row.created_at,
  };
}

function parseCreateSkillBody(body: unknown): {
  name: string;
  description: string;
  longDescription: string | null;
  content: string;
  files: Array<{ path: string; content: string }> | null;
  kind: SkillKind;
  visibility: "private" | "team";
  category: string;
  tags: string[];
  projectId: string | null;
} {
  if (!body || typeof body !== "object") {
    throw new ValidationError("body must be a JSON object");
  }
  const raw = body as Record<string, unknown>;
  const name = readBoundedString(raw.name, "name", MAX_SKILL_NAME_LENGTH);
  const description = readBoundedString(raw.description, "description", MAX_SKILL_DESCRIPTION_LENGTH);
  const kind = raw.kind ?? "skill";
  if (kind !== "skill" && kind !== "prompt") {
    throw new ValidationError("kind must be skill or prompt", { kind: "must be skill or prompt" });
  }
  const rawContent = raw.content ?? raw.skill_md ?? raw.skillMd;
  const content = readBoundedString(
    rawContent,
    "content",
    kind === "prompt" ? MAX_PROMPT_CONTENT_BYTES : MAX_SKILL_CONTENT_BYTES,
    "bytes",
  );
  const longDescription =
    typeof raw.long_description === "string"
      ? raw.long_description.trim()
      : typeof raw.longDescription === "string"
        ? raw.longDescription.trim()
        : null;
  const rawVisibility = raw.visibility ?? "private";
  // Public skills and prompts are first-party only; a user picks from these alone.
  const allowed: readonly string[] =
    kind === "prompt" ? USER_SETTABLE_PROMPT_VISIBILITIES : USER_SETTABLE_SKILL_VISIBILITIES;
  if (typeof rawVisibility !== "string" || !allowed.includes(rawVisibility)) {
    const message = kind === "prompt" ? "must be team" : "must be private or team";
    throw new ValidationError(`${kind === "prompt" ? "prompt " : ""}visibility ${message}`, { visibility: message });
  }
  const files = parseSkillFiles(raw.files);
  if (kind === "prompt" && files !== null) {
    throw new ValidationError("prompts are text-only", { files: "not accepted for prompts" });
  }
  const category =
    typeof raw.category === "string" && raw.category.trim().length > 0 ? raw.category.trim().slice(0, 80) : "Custom";
  const tags = parseCreateSkillTags(raw.tags);
  const projectId = raw.project_id ?? raw.projectId;
  if (projectId !== undefined && projectId !== null && (typeof projectId !== "string" || !isValidUUID(projectId))) {
    throw new ValidationError("project_id must be a valid UUID", { project_id: "must be a valid UUID" });
  }
  if (kind === "prompt" && projectId) {
    throw new ValidationError("prompts are used directly and cannot be added to a project", {
      project_id: "not accepted for prompts",
    });
  }
  return {
    name,
    description,
    longDescription: longDescription && longDescription.length > 0 ? longDescription.slice(0, 4_000) : null,
    content,
    files,
    kind,
    visibility: rawVisibility as "private" | "team",
    category,
    tags,
    projectId: typeof projectId === "string" ? projectId : null,
  };
}

function parseSkillFiles(value: unknown): Array<{ path: string; content: string }> | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw new ValidationError("files must be an array", { files: "must be an array" });
  }
  if (value.length === 0) return null;
  const parsed = parseManualSkillManifestFiles({ entrypoint: "SKILL.md", files: value });
  if (!parsed.valid) {
    throw new ValidationError("invalid skill files", { files: parsed.failure ?? "invalid" });
  }
  if (!parsed.handbook) {
    throw new ValidationError("files must include a non-empty SKILL.md", { files: "SKILL.md required" });
  }
  return [...parsed.files];
}

function parseUpdateSkillBody(
  body: unknown,
  kind: SkillKind,
  currentVisibility: SkillVisibility,
): {
  name: string;
  description: string;
  longDescription: string | null;
  content: string;
  files: Array<{ path: string; content: string }> | null;
  visibility: "private" | "team" | "public";
  category: string;
  tags: string[];
} {
  // A skill (not a prompt) that is already public may stay public on edit; nothing can become public.
  const keepsPublic =
    kind === "skill" &&
    currentVisibility === "public" &&
    body !== null &&
    typeof body === "object" &&
    (body as Record<string, unknown>).visibility === "public";
  const parsed = parseCreateSkillBody(
    body && typeof body === "object"
      ? { ...(body as Record<string, unknown>), kind, ...(keepsPublic ? { visibility: "team" } : {}) }
      : body,
  );
  return {
    name: parsed.name,
    description: parsed.description,
    longDescription: parsed.longDescription,
    content: parsed.content,
    files: parsed.files,
    visibility: keepsPublic ? "public" : parsed.visibility,
    category: parsed.category,
    tags: parsed.tags,
  };
}

function readBoundedString(value: unknown, field: string, max: number, unit: "chars" | "bytes" = "chars"): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError(`${field} is required`, { [field]: "required" });
  }
  const trimmed = value.trim();
  const size = unit === "bytes" ? Buffer.byteLength(trimmed) : trimmed.length;
  if (size > max) {
    throw new ValidationError(`${field} is too long`, { [field]: `max ${max} ${unit}` });
  }
  return trimmed;
}

function parseCreateSkillTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  const rawTags =
    typeof value === "string"
      ? value
          .split(",")
          .map((tag) => tag.trim())
          .filter(Boolean)
      : Array.isArray(value)
        ? value
        : null;
  if (!rawTags) throw new ValidationError("tags must be an array or comma-separated string", { tags: "invalid" });
  const tags = rawTags.map((tag) => {
    if (typeof tag !== "string") throw new ValidationError("tags must contain strings", { tags: "invalid" });
    return tag.trim().toLowerCase().replace(/\s+/g, "-").slice(0, 40);
  });
  return [...new Set(tags.filter(Boolean))].slice(0, MAX_SKILL_TAGS);
}

function skillFilesFromManifest(manifest: unknown): { entrypoint: "SKILL.md"; files: SkillFileResponse[] } {
  const parsed = parseManualSkillManifestFiles(manifest);
  if (!parsed.valid || !parsed.handbook) {
    throw new NotFoundError("skill files", "invalid saved skill manifest");
  }
  return {
    entrypoint: "SKILL.md",
    files: parsed.files
      .map((file) => ({
        path: file.path,
        size_bytes: Buffer.byteLength(file.content),
        content: file.content,
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  };
}

function sortSql(sort: SkillSort): string {
  switch (sort) {
    case "most_used":
      return "COALESCE(st.runs_count, 0) DESC, s.name ASC";
    case "recently_updated":
      return "s.updated_at DESC, s.name ASC";
    case "new":
      return "s.created_at DESC, s.name ASC";
    case "created_by_me":
      return "CASE WHEN s.created_by = $2 THEN 0 ELSE 1 END, s.created_at DESC, s.name ASC";
    case "popular":
      return "COALESCE(st.likes_count, 0) DESC, COALESCE(st.runs_count, 0) DESC, s.name ASC";
  }
}

async function getReadableSkill(
  pool: PgPool,
  key: string,
  ctx: AuthContext,
  options: { installedSql?: string; extraParams?: unknown[] } = {},
): Promise<SkillRow> {
  const params = [ctx.teamId, ctx.userId, ...(options.extraParams ?? []), key];
  const keyIndex = params.length;
  const result = await pool.query<SkillRow>(
    `${skillSelectSql(options.installedSql)}
     WHERE (s.id::text = $${keyIndex} OR s.slug = $${keyIndex})
     LIMIT 1`,
    params,
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError("skill", key);
  if (!canReadSkill(row, ctx)) throw new ForbiddenError("You do not have access to this skill");
  return row;
}

/** One skill as its reader may see it, in the wire shape every skill route returns. */
/** A user-created skill is edited only by its creator or a platform admin. */
export function assertSkillEditor(
  skill: { source_kind: string; created_by: string | null },
  ctx: Pick<AuthContext, "userId" | "userRole">,
): void {
  if (skill.source_kind !== "manual") {
    throw new ValidationError("Only user-created skills can be edited", { source_kind: "not_manual" });
  }
  if (ctx.userRole !== "admin" && skill.created_by !== ctx.userId) {
    throw new ForbiddenError("Only the skill creator can edit this skill");
  }
}

export async function getSkillResponse(pool: PgPool, key: string, ctx: AuthContext): Promise<SkillResponse> {
  return toSkillResponse(await getReadableSkill(pool, key, ctx));
}

async function listPackageFiles(dir: string, root = dir): Promise<SkillFileResponse[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: SkillFileResponse[] = [];

  for (const entry of entries) {
    const abs = join(dir, entry.name);
    const rel = relative(root, abs);
    if (entry.name === ".DS_Store") continue;
    if (entry.isDirectory()) {
      files.push(...(await listPackageFiles(abs, root)));
      continue;
    }
    if (!entry.isFile()) continue;

    const info = await stat(abs);
    const inline =
      info.size <= MAX_INLINE_FILE_BYTES && (entry.name === "SKILL.md" || TEXT_FILE_REGEX.test(entry.name));
    files.push({
      path: rel.split(sep).join("/"),
      size_bytes: info.size,
      content: inline ? await readFile(abs, "utf8") : null,
    });
  }

  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export function createSkillsRoutes({
  pool,
  systemSkillsRoot = DEFAULT_SYSTEM_SKILLS_ROOT,
}: {
  pool: PgPool;
  systemSkillsRoot?: string;
}) {
  async function listSkills(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    if (!ctx.userId) return jsonResponse({ skills: await listPublicSkills(pool, url) });
    const params: unknown[] = [await skillTeamIdForScope(pool, url, ctx), ctx.userId];
    const installedSql = scopedInstalledSql(url, params);
    const where: string[] = [
      `(
        (s.visibility IN ('public', 'community') AND s.status = 'active')
        OR (s.owner_team_id = $1 AND s.visibility <> 'private' AND s.status <> 'archived')
        OR (s.created_by = $2 AND s.status <> 'archived')
      )`,
    ];
    const kind = url.searchParams.get("kind") ?? "skill";
    if (kind !== "skill" && kind !== "prompt") throw new ValidationError("Invalid skill kind");
    params.push(kind);
    where.push(`s.kind = $${params.length}`);

    const search = url.searchParams.get("q")?.trim();
    if (search) {
      params.push(`%${search}%`);
      where.push(
        `(s.name ILIKE $${params.length} OR s.description ILIKE $${params.length} OR s.slug ILIKE $${params.length})`,
      );
    }

    const category = url.searchParams.get("category")?.trim();
    if (category && category !== "all") {
      params.push(category);
      where.push(`s.category = $${params.length}`);
    }

    const sourceKind = url.searchParams.get("source_kind") as SkillSourceKind | "all" | null;
    if (sourceKind && sourceKind !== "all") {
      if (!["system", "manual", "github"].includes(sourceKind)) throw new ValidationError("Invalid source kind");
      params.push(sourceKind);
      where.push(`s.source_kind = $${params.length}`);
    }

    if (url.searchParams.get("installed") === "true") {
      where.push(installedSql);
    }

    if (url.searchParams.get("created_by_me") === "true") {
      where.push("s.created_by = $2");
    }

    const sort = (url.searchParams.get("sort") ?? "popular") as SkillSort;
    if (!["popular", "most_used", "recently_updated", "new", "created_by_me"].includes(sort)) {
      throw new ValidationError("Invalid sort");
    }

    const result = await pool.query<SkillRow>(
      `${skillSelectSql(installedSql)}
       WHERE ${where.join(" AND ")}
       ORDER BY ${sortSql(sort)}
       LIMIT 200`,
      params,
    );
    return jsonResponse({ skills: result.rows.map(toSkillResponse) });
  }

  async function getSkill(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const key = normalizeSkillKey(url.pathname);
    if (!ctx.userId) return jsonResponse({ skill: toPublicSkillWire(await getPublicSkill(pool, key)) });
    const scopedCtx = { ...ctx, teamId: await skillTeamIdForScope(pool, url, ctx) };
    const params: unknown[] = [scopedCtx.teamId, ctx.userId];
    const installedSql = scopedInstalledSql(url, params);
    const row = await getReadableSkill(pool, key, scopedCtx, { installedSql, extraParams: params.slice(2) });
    return jsonResponse({ skill: toSkillResponse(row) });
  }

  async function getSkillFiles(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const key = normalizeSkillKey(url.pathname, "/files");
    const row = ctx.userId ? await getReadableSkill(pool, key, ctx) : await getPublicSkill(pool, key);
    if (row.source_kind === "manual") {
      const requestedVersionId = ctx.userId ? url.searchParams.get("version_id") : null;
      if (requestedVersionId !== null && !isValidUUID(requestedVersionId)) {
        throw new ValidationError("version_id must be a valid UUID", { version_id: "invalid" });
      }
      const versionId = requestedVersionId ?? row.latest_version_id;
      if (!versionId) throw new NotFoundError("skill version", "not_found");
      const version = await pool.query<{ manifest: unknown }>(
        `SELECT manifest
           FROM skill_versions
          WHERE id = $1
            AND skill_id = $2`,
        [versionId, row.id],
      );
      const versionRow = version.rows[0];
      if (!versionRow) throw new NotFoundError("skill version", versionId);
      const { entrypoint, files } = skillFilesFromManifest(versionRow.manifest);
      return jsonResponse({
        skill_id: row.id,
        slug: row.slug,
        entrypoint,
        files,
      });
    }

    if (row.source_kind !== "system" || !SYSTEM_SKILL_SLUGS.has(row.slug)) {
      throw new NotFoundError("skill files", key);
    }

    const root = resolve(systemSkillsRoot);
    const skillDir = resolve(root, row.slug);
    if (!skillDir.startsWith(`${root}${sep}`)) {
      throw new ValidationError("Invalid system skill path");
    }

    const skillFile = resolve(skillDir, "SKILL.md");
    try {
      await stat(skillFile);
    } catch {
      throw new NotFoundError("skill file", "SKILL.md");
    }

    return jsonResponse({
      skill_id: row.id,
      slug: row.slug,
      entrypoint: "SKILL.md",
      files: await listPackageFiles(skillDir),
    });
  }

  async function createSkill(req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.teamId) throw new ForbiddenError("You must belong to a team to create skills");
    const body = parseCreateSkillBody(await readJsonBody<unknown>(req));
    if (body.projectId) {
      await requireSkillScopeWrite(pool, { scopeType: "project", scopeId: body.projectId }, ctx);
    }

    const created = await createManualSkill(pool, {
      name: body.name,
      description: body.description,
      longDescription: body.longDescription,
      content: body.content,
      files: body.files,
      kind: body.kind,
      visibility: body.visibility,
      category: body.category,
      tags: body.tags,
      teamId: ctx.teamId,
      userId: ctx.userId,
      bindScope: body.projectId ? { type: "project", id: body.projectId } : null,
    });

    const fresh = await getReadableSkill(pool, created.skillId, ctx, {
      ...(body.projectId
        ? {
            installedSql: installedBindingSql({ type: "project", idParamIndex: 3 }),
            extraParams: [body.projectId],
          }
        : {}),
    });
    return jsonResponse({ skill: toSkillResponse(fresh) }, 201);
  }

  async function updateSkill(req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.teamId) throw new ForbiddenError("You must belong to a team to edit skills");
    const key = normalizeSkillKey(new URL(req.url).pathname);
    const row = await getReadableSkill(pool, key, ctx);
    assertSkillEditor(row, ctx);

    const body = parseUpdateSkillBody(await readJsonBody<unknown>(req), row.kind, row.visibility);
    await updateManualSkill(pool, {
      skillId: row.id,
      name: body.name,
      description: body.description,
      longDescription: body.longDescription,
      content: body.content,
      files: body.files,
      visibility: body.visibility,
      category: body.category,
      tags: body.tags,
      teamId: ctx.teamId,
      userId: ctx.userId,
    });

    const fresh = await getReadableSkill(pool, row.id, ctx);
    return jsonResponse({ skill: toSkillResponse(fresh) });
  }

  async function likeSkill(req: Request, ctx: AuthContext): Promise<Response> {
    const key = normalizeSkillKey(new URL(req.url).pathname, "/like");
    const row = await getReadableSkill(pool, key, ctx);
    await pool.query(
      `INSERT INTO skill_likes (skill_id, user_id)
       VALUES ($1, $2)
       ON CONFLICT (skill_id, user_id) DO NOTHING`,
      [row.id, ctx.userId],
    );
    await pool.query(
      `INSERT INTO skill_stats (skill_id, likes_count)
       VALUES ($1, 1)
       ON CONFLICT (skill_id) DO UPDATE SET
         likes_count = (SELECT COUNT(*)::int FROM skill_likes WHERE skill_id = $1)`,
      [row.id],
    );
    const fresh = await getReadableSkill(pool, row.id, ctx);
    return jsonResponse({ skill: toSkillResponse(fresh) });
  }

  async function unlikeSkill(req: Request, ctx: AuthContext): Promise<Response> {
    const key = normalizeSkillKey(new URL(req.url).pathname, "/like");
    const row = await getReadableSkill(pool, key, ctx);
    await pool.query(`DELETE FROM skill_likes WHERE skill_id = $1 AND user_id = $2`, [row.id, ctx.userId]);
    await pool.query(
      `INSERT INTO skill_stats (skill_id, likes_count)
       VALUES ($1, 0)
       ON CONFLICT (skill_id) DO UPDATE SET
         likes_count = (SELECT COUNT(*)::int FROM skill_likes WHERE skill_id = $1)`,
      [row.id],
    );
    const fresh = await getReadableSkill(pool, row.id, ctx);
    return jsonResponse({ skill: toSkillResponse(fresh) });
  }

  async function bindSkillToTask(req: Request, ctx: AuthContext): Promise<Response> {
    const key = normalizeSkillKey(new URL(req.url).pathname, "/bindings");
    const scope = parseSkillBindingBody(await readJsonBody<unknown>(req), ctx.userId);
    const { scopeType, scopeId } = scope;
    const row = await getReadableSkill(pool, key, ctx);
    if (!ctx.teamId) throw new ForbiddenError("You must belong to a team to enable skills");
    if (row.status !== "active") {
      throw new ValidationError("Only active skills can be enabled");
    }
    if (row.kind === "prompt") {
      throw new ValidationError("Prompts are used directly and cannot be added");
    }
    if (row.source_kind === "github" || (row.source_kind === "system" && !SYSTEM_SKILL_SLUGS.has(row.slug))) {
      throw new ValidationError("Only Awesomic and manual skills can be enabled right now");
    }

    await requireSkillScopeWrite(pool, scope, ctx);
    const settings = scopeType === "task" ? { mode: "pinned" } : { mode: "available", slash_enabled: true };
    const bindingResult = await pool.query<SkillBindingRow>(
      `INSERT INTO skill_bindings (
         skill_id,
         version_id,
         team_id,
         scope_type,
         scope_id,
         enabled,
         priority,
         settings,
         created_by
       )
       VALUES ($1, $2, $3, $4, $5, TRUE, 0, $6::jsonb, $7)
       ON CONFLICT (
         team_id,
         scope_type,
         COALESCE(scope_id, '00000000-0000-0000-0000-000000000000'::uuid),
         skill_id
       )
       DO UPDATE SET
         enabled = TRUE,
         version_id = EXCLUDED.version_id,
         settings = EXCLUDED.settings,
         created_by = EXCLUDED.created_by
       RETURNING
         id::text,
         skill_id::text,
         version_id::text,
         team_id::text,
         scope_type,
         scope_id::text,
         enabled,
         priority,
         created_at::text`,
      [row.id, row.latest_version_id, ctx.teamId, scopeType, scopeId, JSON.stringify(settings), ctx.userId],
    );
    const binding = bindingResult.rows[0];
    if (!binding) throw new Error("Failed to bind skill");

    await pool.query(
      `INSERT INTO skill_stats (skill_id, installs_count)
       VALUES ($1, 1)
       ON CONFLICT (skill_id) DO UPDATE SET
         installs_count = (SELECT COUNT(*)::int FROM skill_bindings WHERE skill_id = $1 AND enabled = TRUE AND scope_type IN (${MANAGED_SKILL_SCOPES_SQL}))`,
      [row.id],
    );
    const fresh = await getReadableSkill(
      pool,
      row.id,
      ctx,
      scopeType === "team"
        ? { installedSql: installedBindingSql({ type: "team" }) }
        : scopeType === "user"
          ? { installedSql: installedBindingSql({ type: "user" }) }
          : { installedSql: installedBindingSql({ type: scopeType, idParamIndex: 3 }), extraParams: [scopeId] },
    );
    return jsonResponse({ binding: toSkillBindingResponse(binding), skill: toSkillResponse(fresh) }, 201);
  }

  async function unbindSkillFromTask(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const key = normalizeSkillKey(url.pathname, "/bindings");
    const scope = parseSkillBindingScope(url, ctx.userId);
    const { scopeType, scopeId } = scope;
    const row = await getReadableSkill(pool, key, ctx);
    if (!ctx.teamId) throw new ForbiddenError("You must belong to a team to manage skills");

    await requireSkillScopeWrite(pool, scope, ctx);
    await pool.query(
      `UPDATE skill_bindings
          SET enabled = FALSE
        WHERE skill_id = $1 AND team_id = $2 AND scope_type = $3
          AND scope_id IS NOT DISTINCT FROM $4`,
      [row.id, ctx.teamId, scopeType, scopeId],
    );
    await pool.query(
      `INSERT INTO skill_stats (skill_id, installs_count)
       VALUES ($1, 0)
       ON CONFLICT (skill_id) DO UPDATE SET
         installs_count = (SELECT COUNT(*)::int FROM skill_bindings WHERE skill_id = $1 AND enabled = TRUE AND scope_type IN (${MANAGED_SKILL_SCOPES_SQL}))`,
      [row.id],
    );
    const fresh = await getReadableSkill(
      pool,
      row.id,
      ctx,
      scopeType === "team"
        ? { installedSql: installedBindingSql({ type: "team" }) }
        : scopeType === "user"
          ? { installedSql: installedBindingSql({ type: "user" }) }
          : { installedSql: installedBindingSql({ type: scopeType, idParamIndex: 3 }), extraParams: [scopeId] },
    );
    return jsonResponse({ skill: toSkillResponse(fresh) });
  }

  async function listSkillBindings(req: Request, ctx: AuthContext): Promise<Response> {
    const key = normalizeSkillKey(new URL(req.url).pathname, "/bindings");
    const row = await getReadableSkill(pool, key, ctx);
    if (!ctx.teamId) throw new ForbiddenError("You must belong to a team to view skill bindings");
    const result = await pool.query<SkillBindingRow>(
      `SELECT
         id::text,
         skill_id::text,
         version_id::text,
         team_id::text,
         scope_type,
         scope_id::text,
         enabled,
         priority,
         created_at::text
       FROM skill_bindings
      WHERE skill_id = $1 AND team_id = $2 AND enabled = TRUE
        AND scope_type IN (${MANAGED_SKILL_SCOPES_SQL})
        AND (scope_type <> 'user' OR scope_id = $3)
      ORDER BY scope_type, created_at`,
      [row.id, ctx.teamId, ctx.userId],
    );
    return jsonResponse({ bindings: result.rows.map(toSkillBindingResponse) });
  }

  return {
    listSkills,
    createSkill,
    updateSkill,
    getSkill,
    listSkillBindings,
    getSkillFiles,
    likeSkill,
    unlikeSkill,
    bindSkillToTask,
    unbindSkillFromTask,
  };
}
