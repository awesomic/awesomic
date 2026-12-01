/**
 * The brand logo (AWE-244).
 *
 * The crawler downloads the logo the client's site offers; those bytes are
 * stored here as a team asset and served from Studio. The app never hotlinks
 * the client's own site: their domain would show in the page source and in
 * the network panel, and their logo would load from their server on every
 * page view.
 *
 * The logo is stored under a versioned key, so a second lookup never
 * overwrites the bytes a saved brand already points at.
 *
 * Only the team logo's raster types (PNG and WebP, at most 512 px a side) are
 * stored and served. SVG is never stored: it is markup, and the app serves it
 * on Studio's origin. A logo outside those rules is "no logo", never a failed
 * lookup.
 */

import { MAX_TEAM_LOGO_DIMENSION, newTeamLogoVersion, sniffTeamLogo } from "@/api/routes/team-logo.ts";
import type { PgPool } from "@/db/pool.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { buildBrandLogoKey, buildBrandLogoUrl, parseBrandLogoVersion } from "@/storage/keys.ts";

const log = createLogger("brand-logo");

/** The most bytes a brand logo may be. */
export const MAX_BRAND_LOGO_BYTES = 512 * 1024;

export const BRAND_LOGO_ROUTE_PATH =
  /^\/teams\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/brand-logo$/i;

type BrandLogoStorage = Pick<StorageDriver, "put" | "getStream" | "head">;

/**
 * The image a brand logo is, read from its header alone, or null when it is
 * not one the app serves. The team logo's own reader decides: the same two
 * raster types, and the same pixel cap, so the app never decodes a large
 * bitmap from a crawled file that is small on disk.
 */
function readBrandLogo(bytes: Uint8Array): { contentType: string } | null {
  const image = sniffTeamLogo(bytes);
  if (!image) return null;
  if (image.width < 1 || image.height < 1) return null;
  if (image.width > MAX_TEAM_LOGO_DIMENSION || image.height > MAX_TEAM_LOGO_DIMENSION) return null;
  return image;
}

interface BrandLogoStorageDeps {
  storage?: BrandLogoStorage;
}

/**
 * Stores the logo bytes as a team asset and returns the Studio URL that
 * serves them. Returns null when the bytes are not an image we serve (the
 * wrong type, too many bytes or too many pixels), so a brand without a logo is
 * still a brand.
 *
 * The content type is read from the bytes, not taken from the crawler's
 * header: what the server claims the file is and what the file is may differ,
 * and the app serves these bytes on its own origin.
 */
export async function storeBrandLogo(
  teamId: string,
  bytes: Uint8Array,
  deps: BrandLogoStorageDeps = {},
): Promise<string | null> {
  if (bytes.byteLength > MAX_BRAND_LOGO_BYTES) return null;
  const image = readBrandLogo(bytes);
  if (!image) return null;

  const store = deps.storage ?? getStorageDriver();
  const version = newTeamLogoVersion();
  const key = buildBrandLogoKey(teamId, version);
  // Copied into a fresh array: the crawler's bytes are a plain `Uint8Array`,
  // which `Blob` does not accept as a part.
  const body = new Uint8Array(bytes.byteLength);
  body.set(bytes);
  await store.put(key, new Blob([body]).stream(), {
    contentType: image.contentType,
    sizeBytes: bytes.byteLength,
  });
  return buildBrandLogoUrl(teamId, version);
}

/**
 * Deletes a stored brand logo.
 *
 * A lookup stores its logo before its result lands on the plan; a result that
 * does not land (another lookup or a confirm answered first, or the write
 * failed) deletes its own logo, so nothing unserved stays behind in storage.
 *
 * A logo that cannot be deleted is wasted bytes, never a wrong logo: the URL
 * that served it is gone either way.
 */
export async function deleteBrandLogo(teamId: string, version: string): Promise<void> {
  try {
    await getStorageDriver().delete(buildBrandLogoKey(teamId, version));
  } catch (error) {
    log.warn("an unused brand logo could not be deleted", {
      team_id: teamId,
      version,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Serves a team's brand logo.
 *
 * The bytes are found by the version in the URL, so a client that guessed a
 * version would get nothing: the version is the secret, and the URL only
 * reaches the browser of someone who already has the brand.
 *
 * A team that no longer exists serves nothing: account deletion removes its
 * logos, and a lookup that stored one after the deletion's inventory must not
 * publish it again.
 */
export function createBrandLogoHandler(deps: BrandLogoStorageDeps & { pool: Pick<PgPool, "query"> }) {
  const store = (): BrandLogoStorage => deps.storage ?? getStorageDriver();

  async function handleGetLogo(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const teamId = url.pathname.match(BRAND_LOGO_ROUTE_PATH)?.[1]?.toLowerCase();
    if (!teamId) throw new ValidationError("Invalid team id");
    const version = parseBrandLogoVersion(url.searchParams.get("v"));
    if (!version) throw new NotFoundError("brand logo", teamId);
    const team = await deps.pool.query("SELECT 1 FROM teams WHERE id = $1", [teamId]);
    if (team.rows.length === 0) throw new NotFoundError("brand logo", teamId);

    const key = buildBrandLogoKey(teamId, version);
    const head = await store().head(key);
    if (!head || head.size > MAX_BRAND_LOGO_BYTES) throw new NotFoundError("brand logo", teamId);

    const bytes = new Uint8Array(await new Response(await store().getStream(key)).arrayBuffer());
    const image = readBrandLogo(bytes);
    if (!image) throw new NotFoundError("brand logo", teamId);

    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": image.contentType,
        "Content-Length": String(bytes.byteLength),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, max-age=300, must-revalidate",
      },
    });
  }

  return { handleGetLogo };
}
