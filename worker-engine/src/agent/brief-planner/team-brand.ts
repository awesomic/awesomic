/**
 * The team's saved brand (AWE-244).
 *
 * `brand_configs` (migration 048) holds one row per team. Nothing read or
 * wrote it until this task: the brief planner is the first reader and the
 * first writer.
 *
 * Two rules:
 *   - a team with a saved brand is never asked for its website, so the
 *     planner gets the brand before it asks anything;
 *   - a saved brand is never overwritten silently. "Use this brand" writes it
 *     once; a second write is refused and the caller is told the team
 *     already has one.
 *
 * The brand's tagline has a column of its own (migration 411). `voice_tone` is the brand's tone for the presentations
 * pipeline, so a website's tagline never goes there.
 *
 * The JSONB columns are guarded on read: `pg` returns parsed objects, but
 * older pooling paths and some SDKs return strings.
 */

import { HEX_COLOR, MAX_BRAND_COLORS, MAX_BRAND_TEXT } from "@/agent/brief-planner/brand-lookup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { teamMembershipSql } from "@/projects/collaboration.ts";
import type { BrandFacts } from "@/shared/types/brief-plan.ts";
import { buildBrandLogoUrl, parseTeamBrandLogoVersion } from "@/storage/keys.ts";

interface BrandRow {
  name: string | null;
  palette: unknown;
  logo_urls: unknown;
  tagline: string | null;
}

function safeParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > MAX_BRAND_TEXT ? trimmed.slice(0, MAX_BRAND_TEXT - 1).trimEnd() : trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The team's saved brand, or null when the team has none.
 *
 * A row without a name is not a brand: the planner would then skip the
 * website question for a team that never said what it is called.
 */
export async function readTeamBrand(pool: PgPool, teamId: string): Promise<BrandFacts | null> {
  const { rows } = await pool.query<BrandRow>(
    "SELECT name, palette, logo_urls, tagline FROM brand_configs WHERE team_id = $1",
    [teamId],
  );
  const row = rows[0];
  if (!row) return null;

  const name = text(row.name);
  if (!name) return null;

  const palette = typeof row.palette === "string" ? safeParse(row.palette) : row.palette;
  const logoUrls = typeof row.logo_urls === "string" ? safeParse(row.logo_urls) : row.logo_urls;

  const colors =
    isPlainObject(palette) && Array.isArray(palette.colors)
      ? palette.colors
          .filter((value): value is string => typeof value === "string")
          .map((value) => value.trim().toLowerCase())
          .filter((value) => HEX_COLOR.test(value))
          .slice(0, MAX_BRAND_COLORS)
      : [];

  // The saved brand's logo is a Studio team asset: it was stored when the
  // brand was confirmed, so it is served from Studio and never hotlinked from
  // the client's own site. A row that points anywhere else — an older write,
  // another team's asset, a site on the internet — is not shown: the browser
  // would fetch it, and the client's visitor would go with it.
  const storedLogo = isPlainObject(logoUrls) ? text(logoUrls.primary) : null;
  const logoVersion = parseTeamBrandLogoVersion(teamId, storedLogo);
  const logoUrl = logoVersion ? buildBrandLogoUrl(teamId, logoVersion) : null;

  return {
    name,
    logoUrl,
    colors,
    tagline: text(row.tagline),
  };
}

/**
 * Writes the team's brand, once. Returns false when the team already had one.
 *
 * The unique index on `team_id` makes the second write a no-op, so an
 * existing brand is never overwritten: the caller is told the team already
 * has one and asks the client instead.
 */
export async function saveTeamBrand(pool: PgPool, teamId: string, brand: BrandFacts): Promise<boolean> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO brand_configs (team_id, name, palette, logo_urls, tagline)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5)
     ON CONFLICT (team_id) DO NOTHING
     RETURNING id`,
    [
      teamId,
      brand.name,
      JSON.stringify({ colors: brand.colors }),
      JSON.stringify(brand.logoUrl ? { primary: brand.logoUrl } : {}),
      brand.tagline,
    ],
  );
  return rows.length > 0;
}

/**
 * Whether this caller may write the team's brand: a member of that team, or
 * a platform admin.
 *
 * Edit access to the task is not enough. A cross-team project collaborator
 * edits a project, and a task they start there belongs to the project's
 * team — a team they are not a member of. The brand is the whole team's, so
 * only its own members write it.
 */
export async function canWriteTeamBrand(pool: PgPool, teamId: string, ctx: AuthContext): Promise<boolean> {
  if (ctx.userRole === "admin") return true;
  const { rows } = await pool.query<{ member: boolean }>(`SELECT ${teamMembershipSql("$1", "$2")} AS member`, [
    teamId,
    ctx.userId,
  ]);
  return rows[0]?.member === true;
}
