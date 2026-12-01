import { createHash, randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { parseManualSkillManifestFiles } from "@/skills/manual-skill-manifest.ts";

export type ManualSkillVisibility = "private" | "team" | "public";
/**
 * The visibilities a user, or their agent, may set on a skill. `public` is not
 * among them: public skills are first-party only. Rows already public keep it.
 */
export const USER_SETTABLE_SKILL_VISIBILITIES = ["private", "team"] as const satisfies readonly ManualSkillVisibility[];
/** A prompt is always shared with its team. */
export const USER_SETTABLE_PROMPT_VISIBILITIES = ["team"] as const satisfies readonly ManualSkillVisibility[];
export type ManualSkillKind = "skill" | "prompt";
export type ManualSkillBindScope = { type: "user" | "task" | "project"; id: string };
export const MANAGED_SKILL_SCOPES = ["team", "project", "task", "user"] as const;
export type ManagedSkillScope = (typeof MANAGED_SKILL_SCOPES)[number];
const MANAGED_SKILL_SCOPES_SQL = MANAGED_SKILL_SCOPES.map((scope) => `'${scope}'`).join(", ");

export interface CreateManualSkillInput {
  name: string;
  description: string;
  longDescription?: string | null;
  content: string;
  files?: readonly ManualSkillFile[] | null;
  kind?: ManualSkillKind;
  visibility: ManualSkillVisibility;
  category: string;
  tags: readonly string[];
  teamId: string;
  userId: string;
  bindScope?: ManualSkillBindScope | null;
}

export interface CreatedManualSkill {
  skillId: string;
  versionId: string;
  slug: string;
  bindingId: string | null;
}

export interface ManualSkillFile {
  path: string;
  content: string;
}

export interface UpdateManualSkillInput {
  skillId: string;
  name: string;
  description: string;
  longDescription?: string | null;
  content: string;
  files?: readonly ManualSkillFile[] | null;
  visibility: ManualSkillVisibility;
  category: string;
  tags: readonly string[];
  teamId: string;
  userId: string;
}

type ManualSkillManifest = {
  entrypoint: "SKILL.md";
  files: Array<{ path: string; size_bytes: number; content: string }>;
};

export interface UpdatedManualSkill {
  skillId: string;
  versionId: string;
}

export function manualSkillSlug(name: string): string {
  const base = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return `${base || "skill"}-${randomUUID().slice(0, 8)}`;
}

export function manualSkillManifest(content: string): ManualSkillManifest {
  const manifest: ManualSkillManifest = {
    entrypoint: "SKILL.md",
    files: [{ path: "SKILL.md", size_bytes: Buffer.byteLength(content), content }],
  };
  requireValidManualSkillManifest(manifest);
  return manifest;
}

export function manualSkillManifestFromFiles(files: readonly ManualSkillFile[]): ManualSkillManifest {
  const manifest: ManualSkillManifest = {
    entrypoint: "SKILL.md",
    files: files
      .map((file) => ({ path: file.path, size_bytes: Buffer.byteLength(file.content), content: file.content }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  };
  requireValidManualSkillManifest(manifest);
  return manifest;
}

function requireValidManualSkillManifest(manifest: ManualSkillManifest): void {
  const parsed = parseManualSkillManifestFiles(manifest);
  if (!parsed.valid || !parsed.handbook) throw new Error("manual skill must include a valid non-empty SKILL.md");
}

export function manualSkillDigest(manifest: ManualSkillManifest): string {
  const hash = createHash("sha256");
  for (const file of manifest.files) {
    hash.update(file.path);
    hash.update("\0");
    hash.update(file.content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

export async function createManualSkill(pool: PgPool, input: CreateManualSkillInput): Promise<CreatedManualSkill> {
  const slug = manualSkillSlug(input.name);
  const manifest =
    input.files && input.files.length > 0
      ? manualSkillManifestFromFiles(input.files)
      : manualSkillManifest(input.content);
  const contentDigest = manualSkillDigest(manifest);
  const client = await pool.connect();
  let skillId: string;
  let versionId: string;
  let bindingId: string | null = null;
  try {
    await client.query("BEGIN");
    const skillResult = await client.query<{ id: string }>(
      `INSERT INTO skills (
         slug,
         name,
         description,
         long_description,
         kind,
         owner_team_id,
         created_by,
         visibility,
         category,
         tags,
         source_kind,
         source_path,
         status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text[], 'manual', 'SKILL.md', 'active')
       RETURNING id::text`,
      [
        slug,
        input.name,
        input.description,
        input.longDescription ?? null,
        input.kind ?? "skill",
        input.teamId,
        input.userId,
        input.visibility,
        input.category,
        [...input.tags],
      ],
    );
    const insertedSkillId = skillResult.rows[0]?.id;
    if (!insertedSkillId) throw new Error("Failed to create skill");
    skillId = insertedSkillId;

    const versionResult = await client.query<{ id: string }>(
      `INSERT INTO skill_versions (
         skill_id,
         version_label,
         content_digest,
         manifest,
         file_count,
         size_bytes,
         validation_status,
         risk_level,
         created_by
       )
       VALUES ($1, 'v1', $2, $3::jsonb, $4, $5, 'pending', 'low', $6)
       RETURNING id::text`,
      [
        skillId,
        contentDigest,
        JSON.stringify(manifest),
        manifest.files.length,
        manifest.files.reduce((total, file) => total + file.size_bytes, 0),
        input.userId,
      ],
    );
    const insertedVersionId = versionResult.rows[0]?.id;
    if (!insertedVersionId) throw new Error("Failed to create skill version");
    versionId = insertedVersionId;

    await client.query(`UPDATE skills SET latest_version_id = $1 WHERE id = $2`, [versionId, skillId]);

    if (input.bindScope) {
      const settings =
        input.bindScope.type === "project" ? { mode: "available", slash_enabled: true } : { mode: "pinned" };
      const bindingResult = await client.query<{ id: string }>(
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
         RETURNING id::text`,
        [
          skillId,
          versionId,
          input.teamId,
          input.bindScope.type,
          input.bindScope.id,
          JSON.stringify(settings),
          input.userId,
        ],
      );
      bindingId = bindingResult.rows[0]?.id ?? null;
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  return { skillId, versionId, slug, bindingId };
}

export async function updateManualSkill(pool: PgPool, input: UpdateManualSkillInput): Promise<UpdatedManualSkill> {
  const manifest =
    input.files && input.files.length > 0
      ? manualSkillManifestFromFiles(input.files)
      : manualSkillManifest(input.content);
  const contentDigest = manualSkillDigest(manifest);
  const sizeBytes = manifest.files.reduce((total, file) => total + file.size_bytes, 0);
  const fileCount = manifest.files.length;
  const client = await pool.connect();
  let versionId: string;

  try {
    await client.query("BEGIN");
    const existingVersion = await client.query<{ id: string }>(
      `SELECT id::text
         FROM skill_versions
        WHERE skill_id = $1 AND content_digest = $2
        LIMIT 1`,
      [input.skillId, contentDigest],
    );
    const existingVersionId = existingVersion.rows[0]?.id;

    if (existingVersionId) {
      versionId = existingVersionId;
    } else {
      const versionCount = await client.query<{ count: string | number }>(
        `SELECT COUNT(*) AS count
           FROM skill_versions
          WHERE skill_id = $1`,
        [input.skillId],
      );
      const nextVersionNumber = Number(versionCount.rows[0]?.count ?? 0) + 1;
      const versionResult = await client.query<{ id: string }>(
        `INSERT INTO skill_versions (
           skill_id,
           version_label,
           content_digest,
           manifest,
           file_count,
           size_bytes,
           validation_status,
           risk_level,
           created_by
         )
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, 'pending', 'low', $7)
         RETURNING id::text`,
        [
          input.skillId,
          `v${nextVersionNumber}`,
          contentDigest,
          JSON.stringify(manifest),
          fileCount,
          sizeBytes,
          input.userId,
        ],
      );
      const insertedVersionId = versionResult.rows[0]?.id;
      if (!insertedVersionId) throw new Error("Failed to update skill version");
      versionId = insertedVersionId;
    }

    await client.query(
      `UPDATE skills
          SET name = $1,
              description = $2,
              long_description = $3,
              visibility = $4,
              category = $5,
              tags = $6::text[],
              latest_version_id = $7
        WHERE id = $8`,
      [
        input.name,
        input.description,
        input.longDescription ?? null,
        input.visibility,
        input.category,
        [...input.tags],
        versionId,
        input.skillId,
      ],
    );

    await client.query(
      `UPDATE skill_bindings
          SET version_id = $1
        WHERE skill_id = $2
          AND team_id = $3
          AND enabled = TRUE
          AND scope_type IN (${MANAGED_SKILL_SCOPES_SQL})`,
      [versionId, input.skillId, input.teamId],
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  return { skillId: input.skillId, versionId };
}
