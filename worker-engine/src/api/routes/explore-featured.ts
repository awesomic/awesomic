import { CAPABILITY_ROWS } from "@/agent/model-capabilities/catalog.ts";
import type { FallbackTrendsLoader } from "@/api/lib/explore-fallback-trends.ts";
import { publicGalleryItemVisible } from "@/api/lib/gallery-public-eligibility.ts";
import { mapPublicItemRow, publicGalleryItemSelect } from "@/api/lib/gallery-public-item-query.ts";
import { withoutBlockedCreatorsWork } from "@/api/lib/user-blocks.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { RateLimiter } from "@/api/middleware/rate-limit.ts";
import { preAuthClientIp } from "@/api/pre-auth-mutation-rate-limit.ts";
import { jsonResponse } from "@/api/utils.ts";
import { appLogoPathSql } from "@/apps/app-wire.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ExploreCardWire } from "@/explore/wire.ts";
import { skillCoverPreview } from "@/skills/skill-cover.ts";
import { galleryViewerHeaders, galleryViewerId } from "./gallery-likes.ts";
import { PUBLIC_SKILL_SELECT_SQL, type PublicSkillReadRow, toPublicSkillWire } from "./skills-public-read.ts";

export const EXPLORE_FEATURED_TYPES = ["gallery_item", "skill", "app_toolkit", "mcp_server", "agent"] as const;
export type ExploreFeaturedType = (typeof EXPLORE_FEATURED_TYPES)[number];

export interface ExploreFeaturedRow {
  id: string;
  item_type: ExploreFeaturedType;
  item_ref: string;
  position: number;
}

type Queryable = Pick<PgPool, "query">;

interface ResolvedFeaturedItem {
  card: ExploreCardWire;
  title: string;
}

type FeaturedReference = Pick<ExploreFeaturedRow, "item_type" | "item_ref">;

export function featuredKey(itemType: ExploreFeaturedType, itemRef: string): string {
  return `${itemType}\u0000${itemRef}`;
}

/** A card with no author or models (apps, MCP servers, agents); no preview unless given. */
function catalogCard(
  card: Pick<ExploreCardWire, "type" | "ref" | "title" | "subtitle" | "href"> &
    Partial<Pick<ExploreCardWire, "preview">>,
): ExploreCardWire {
  return {
    preview: { kind: "none", url: null, poster: null },
    ...card,
    author: null,
    author_private: false,
    models: [],
  };
}

/** Resolve curated references through each catalog's public visibility rule in bounded queries. */
export async function resolveExploreFeaturedItems(
  db: Queryable,
  references: FeaturedReference[],
): Promise<Map<string, ResolvedFeaturedItem>> {
  const refsByType = new Map<ExploreFeaturedType, string[]>();
  for (const { item_type, item_ref } of references) {
    const refs = refsByType.get(item_type) ?? [];
    if (!refs.includes(item_ref)) refs.push(item_ref);
    refsByType.set(item_type, refs);
  }
  const resolved = new Map<string, ResolvedFeaturedItem>();
  const galleryRefs = refsByType.get("gallery_item") ?? [];
  const skillRefs = refsByType.get("skill") ?? [];
  const toolkitRefs = refsByType.get("app_toolkit") ?? [];
  const mcpRefs = refsByType.get("mcp_server") ?? [];
  const [galleryRows, skillRows, toolkitRows, mcpRows] = await Promise.all([
    galleryRefs.length
      ? db.query(
          `${publicGalleryItemSelect()} WHERE gi.id::text = ANY($1::text[]) AND ${publicGalleryItemVisible("gi")}`,
          [galleryRefs],
        )
      : Promise.resolve({ rows: [] }),
    skillRefs.length
      ? db.query<PublicSkillReadRow>(
          `${PUBLIC_SKILL_SELECT_SQL}
            WHERE (s.id::text = ANY($1::text[]) OR s.slug = ANY($1::text[]))
              AND s.status = 'active'
              AND s.visibility IN ('public', 'community')`,
          [skillRefs],
        )
      : Promise.resolve({ rows: [] as PublicSkillReadRow[] }),
    toolkitRefs.length
      ? db.query(
          `SELECT toolkit, name, description, ${appLogoPathSql("toolkit")} AS logo_url
             FROM app_catalog
            WHERE toolkit = ANY($1::text[]) AND connectable = TRUE`,
          [toolkitRefs],
        )
      : Promise.resolve({ rows: [] }),
    mcpRefs.length
      ? db.query(
          `SELECT id::text, slug, display_name, description
             FROM mcp_servers
            WHERE (id::text = ANY($1::text[]) OR slug = ANY($1::text[]))
              AND status = 'active'
              AND visibility IN ('public', 'community')`,
          [mcpRefs],
        )
      : Promise.resolve({ rows: [] }),
  ]);

  for (const row of galleryRows.rows) {
    const item = mapPublicItemRow(row);
    const itemRef = String(item.id);
    const previewKind = item.motionUrl ? "video" : item.thumbnailUrl ? "image" : "none";
    resolved.set(featuredKey("gallery_item", itemRef), {
      title: item.title ?? "Untitled",
      card: {
        type: "made",
        ref: itemRef,
        title: item.title ?? "Untitled",
        subtitle: typeof item.metadata?.description === "string" ? item.metadata.description : null,
        preview: {
          kind: previewKind,
          url: item.motionUrl ?? item.thumbnailUrl ?? null,
          poster: item.motionUrl ? (item.thumbnailUrl ?? null) : null,
        },
        author: item.author
          ? {
              id: item.author.id,
              display_name: item.author.displayName,
              avatar_url: item.author.avatarUrl,
              profile_url: item.author.profileUrl,
            }
          : null,
        author_private: item.authorPrivate,
        models: item.models,
        href: `/explore/p/${encodeURIComponent(itemRef)}`,
      },
    });
  }

  for (const row of skillRows.rows) {
    const item = toPublicSkillWire(row);
    const type = item.kind === "prompt" ? "prompt" : "skill";
    for (const itemRef of skillRefs.filter((ref) => ref === item.id || ref === item.slug)) {
      resolved.set(featuredKey("skill", itemRef), {
        title: item.name,
        card: {
          type,
          ref: itemRef,
          title: item.name,
          subtitle: item.description ?? null,
          preview: skillCoverPreview(item.cover_url, item.cover_poster_url),
          author: item.author,
          author_private: item.author_private,
          models: [],
          href: `/explore/${type === "prompt" ? "prompts" : "skills"}/${encodeURIComponent(item.slug)}`,
        },
      });
    }
  }

  for (const item of toolkitRows.rows) {
    const itemRef = String(item.toolkit);
    resolved.set(featuredKey("app_toolkit", itemRef), {
      title: item.name,
      card: catalogCard({
        type: "app",
        ref: itemRef,
        title: item.name,
        subtitle: item.description ?? null,
        preview: { kind: "logo", url: item.logo_url ?? null, poster: null },
        href: `/explore/apps/${encodeURIComponent(item.toolkit)}`,
      }),
    });
  }

  for (const item of mcpRows.rows) {
    for (const itemRef of mcpRefs.filter((ref) => ref === String(item.id) || ref === item.slug)) {
      resolved.set(featuredKey("mcp_server", itemRef), {
        title: item.display_name,
        card: catalogCard({
          type: "app",
          ref: itemRef,
          title: item.display_name,
          subtitle: item.description ?? null,
          href: `/explore/apps/${encodeURIComponent(item.slug ?? itemRef)}`,
        }),
      });
    }
  }

  for (const itemRef of refsByType.get("agent") ?? []) {
    const model = CAPABILITY_ROWS.find((row) => row.id === itemRef && row.selectable);
    if (!model) continue;
    resolved.set(featuredKey("agent", itemRef), {
      title: model.displayName,
      card: catalogCard({
        type: "agent",
        ref: itemRef,
        title: model.displayName,
        subtitle: model.provider,
        href: `/explore/agents/${encodeURIComponent(itemRef)}`,
      }),
    });
  }
  return resolved;
}

/**
 * fallbackTrends fills an empty curated list with public trends, so Featured is never blank.
 * The admin curation routes read explore_featured directly and never see these fallback cards.
 */
export function createExploreFeaturedHandlers(
  pool: PgPool,
  anonymousRateLimiter?: RateLimiter,
  fallbackTrends?: FallbackTrendsLoader,
) {
  return {
    async list(req: Request, ctx: AuthContext): Promise<Response> {
      if (!ctx.userId) {
        const limited = await anonymousRateLimiter?.check(preAuthClientIp(req));
        if (limited) return limited;
      }
      const rows = await pool.query<ExploreFeaturedRow>(
        `SELECT id::text, item_type, item_ref, position
           FROM explore_featured
          ORDER BY position, created_at, id`,
      );
      const resolved = await resolveExploreFeaturedItems(pool, rows.rows);
      const curated: ExploreCardWire[] = [];
      for (const row of rows.rows) {
        const item = resolved.get(featuredKey(row.item_type, row.item_ref));
        if (item) curated.push(item.card);
      }
      // As in every Trends read, the work of a creator this viewer blocked is gone from Featured.
      const viewerId = galleryViewerId(ctx);
      const items = await withoutBlockedCreatorsWork(pool, viewerId, curated);
      if (items.length === 0 && fallbackTrends) {
        const fallback = await withoutBlockedCreatorsWork(pool, viewerId, await fallbackTrends.load());
        return jsonResponse({ items: fallback, fallback: true }, 200, galleryViewerHeaders(viewerId));
      }
      return jsonResponse({ items }, 200, galleryViewerHeaders(viewerId));
    },
  };
}
