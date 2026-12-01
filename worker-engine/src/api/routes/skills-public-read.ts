import type { PgPool } from "@/db/pool.ts";
import { NotFoundError, ValidationError } from "@/shared/index.ts";

export interface PublicSkillAuthorWire {
  id: string;
  display_name: string;
  avatar_url: string | null;
  profile_url: string;
}

export interface PublicSkillWire {
  id: string;
  slug: string;
  name: string;
  description: string;
  long_description: string | null;
  kind: "skill" | "prompt";
  category: string;
  tags: string[];
  source_kind: "system" | "manual" | "github";
  visibility: "public" | "community";
  verified: boolean;
  version: string | null;
  author: PublicSkillAuthorWire | null;
  author_private: boolean;
  cover_url: string | null;
  cover_poster_url: string | null;
}

export interface PublicSkillReadRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  long_description: string | null;
  kind: "skill" | "prompt";
  category: string;
  tags: string[];
  source_kind: "system" | "manual" | "github";
  visibility: "public" | "community";
  latest_version_id: string | null;
  latest_version_label: string | null;
  validation_status: string | null;
  created_by: string | null;
  author_name: string | null;
  author_avatar_url: string | null;
  author_profile_public: boolean | null;
  author_disabled: boolean | null;
  cover_url: string | null;
  cover_poster_url: string | null;
}

export const PUBLIC_SKILL_SELECT_SQL = `
  SELECT s.id::text,
         s.slug,
         s.name,
         s.description,
         s.long_description,
         s.kind,
         s.category,
         s.tags,
         s.source_kind,
         s.visibility,
         s.latest_version_id::text,
         sv.version_label AS latest_version_label,
         sv.validation_status,
         s.created_by::text,
         author.name AS author_name,
         author.avatar_url AS author_avatar_url,
         author.profile_public AS author_profile_public,
         author.disabled AS author_disabled,
         s.cover_url,
         s.cover_poster_url
    FROM skills s
    LEFT JOIN skill_versions sv ON sv.id = s.latest_version_id AND sv.skill_id = s.id
    LEFT JOIN users author ON author.id = s.created_by
    LEFT JOIN skill_stats st ON st.skill_id = s.id`;

export async function listPublicSkills(pool: PgPool, url: URL): Promise<PublicSkillWire[]> {
  const params: unknown[] = [];
  const where = ["s.status = 'active'", "s.visibility IN ('public', 'community')"];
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
  const sourceKind = url.searchParams.get("source_kind");
  if (sourceKind && sourceKind !== "all") {
    if (!["system", "manual", "github"].includes(sourceKind)) throw new ValidationError("Invalid source kind");
    params.push(sourceKind);
    where.push(`s.source_kind = $${params.length}`);
  }
  const sort = url.searchParams.get("sort") ?? "popular";
  const order = publicSkillSortSql(sort);
  const result = await pool.query<PublicSkillReadRow>(
    `${PUBLIC_SKILL_SELECT_SQL} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT 200`,
    params,
  );
  return result.rows.map(toPublicSkillWire);
}

export async function getPublicSkill(pool: PgPool, key: string): Promise<PublicSkillReadRow> {
  const result = await pool.query<PublicSkillReadRow>(
    `${PUBLIC_SKILL_SELECT_SQL}
      WHERE (s.id::text = $1 OR s.slug = $1)
        AND s.status = 'active'
        AND s.visibility IN ('public', 'community')
      LIMIT 1`,
    [key],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError("skill", key);
  return row;
}

export function toPublicSkillWire(row: PublicSkillReadRow): PublicSkillWire {
  const authorVisible = row.created_by !== null && row.author_profile_public === true && row.author_disabled !== true;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    long_description: row.long_description,
    kind: row.kind,
    category: row.category,
    tags: row.tags ?? [],
    source_kind: row.source_kind,
    visibility: row.visibility,
    verified: row.source_kind === "system" || row.validation_status === "passed",
    version: row.latest_version_label,
    author: authorVisible
      ? {
          id: row.created_by as string,
          display_name: row.author_name?.trim() || "Awesomic creator",
          avatar_url: row.author_avatar_url,
          profile_url: `/u/${row.created_by}`,
        }
      : null,
    author_private: row.author_profile_public === false || row.author_disabled === true,
    cover_url: row.cover_url,
    cover_poster_url: row.cover_poster_url,
  };
}

function publicSkillSortSql(sort: string): string {
  switch (sort) {
    case "most_used":
      return "COALESCE(st.runs_count, 0) DESC, s.name ASC";
    case "recently_updated":
      return "s.updated_at DESC, s.name ASC";
    case "new":
      return "s.created_at DESC, s.name ASC";
    case "popular":
      return "COALESCE(st.likes_count, 0) DESC, COALESCE(st.runs_count, 0) DESC, s.name ASC";
    default:
      throw new ValidationError("Invalid sort");
  }
}
