// Team logo routes (custom branding):
//   POST   /teams/logo           — upload/replace the team logo (team owner or platform admin)
//   DELETE /teams/logo           — remove it, restoring default Awesomic branding (same people)
//   GET    /teams/:team_id/logo  — the logo bytes (public, like user avatars: <img>/<link rel=icon> cannot send a bearer)
//
// The body is a raw WebP or PNG blob, not multipart. The UI rasterizes whatever
// the admin picked (PNG, JPEG, WebP, or SVG) onto a canvas and encodes WebP
// before upload (`ui/src/utils/resize-image.ts`); WebKit's canvas encodes PNG
// instead, so PNG is accepted too. SVG markup never reaches storage and the GET
// handler only ever serves a raster under an allowlisted content-type. The
// magic-byte and header checks below are the server-side half of that
// contract: a caller that skips the UI still cannot store HTML/SVG, or a
// decompression bomb, as a team logo.
//
// Each upload writes its own versioned key (`buildTeamLogoKey`) and only then
// points `teams.logo_url` at it, so a failed replace leaves the live logo
// intact; the previous version's bytes are removed after the pointer moves.

import type { AuthContext } from "@/api/middleware/auth.ts";
import { canManageTeamSettings } from "@/api/routes/team-settings.ts";
import { jsonResponse } from "@/api/utils.ts";
import { accountWriteEligibleUserSql } from "@/db/account-write-eligibility.ts";
import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { buildTeamLogoKey, buildTeamLogoUrl, parseTeamLogoVersion, teamLogoKeysForUrl } from "@/storage/keys.ts";

const log = createLogger("team-logo");

/** The only content types a team logo is stored or served as. */
export const TEAM_LOGO_CONTENT_TYPES = ["image/webp", "image/png"] as const;
type TeamLogoContentType = (typeof TEAM_LOGO_CONTENT_TYPES)[number];
export const MAX_TEAM_LOGO_BYTES = 1_000_000;
/** The UI encodes at most 256 px on the long side; anything past this is not ours to decode. */
export const MAX_TEAM_LOGO_DIMENSION = 512;
export const TEAM_LOGO_ROUTE_PATH = /^\/teams\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/logo$/i;

type TeamLogoStorage = Pick<StorageDriver, "put" | "delete" | "head" | "getStream">;
type TeamLogoPool = Pick<PgPool, "query" | "connect">;

interface TeamLogoImage {
  contentType: TeamLogoContentType;
  width: number;
  height: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

function readUint24LE(view: DataView, at: number): number {
  return view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getUint8(at + 2) << 16);
}

/**
 * The format and pixel size of a WebP (`VP8 `, `VP8L` or `VP8X` first chunk)
 * or PNG (`IHDR`) image, read from its header alone. Null for anything else,
 * including a WebP whose first chunk is none of those three.
 */
export function sniffTeamLogo(bytes: Uint8Array): TeamLogoImage | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 24 && PNG_SIGNATURE.every((byte, i) => bytes[i] === byte)) {
    if (ascii(bytes, 12, 16) !== "IHDR") return null;
    return { contentType: "image/png", width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (bytes.length < 30 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 12) !== "WEBP") return null;
  switch (ascii(bytes, 12, 16)) {
    case "VP8X":
      // Extended format: the canvas size every frame and the alpha plane live in.
      return { contentType: "image/webp", width: readUint24LE(view, 24) + 1, height: readUint24LE(view, 27) + 1 };
    case "VP8 ": {
      // Lossy keyframe: 3-byte frame tag, start code 9d 01 2a, then 14-bit dimensions.
      if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      return { contentType: "image/webp", width, height };
    }
    case "VP8L": {
      // Lossless: signature 0x2f, then width-1 and height-1 as packed 14-bit fields.
      if (bytes[20] !== 0x2f) return null;
      const bits = view.getUint32(21, true);
      return { contentType: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    default:
      return null;
  }
}

class PayloadTooLargeSignal extends Error {}

/** Reads the body, refusing as soon as it passes `max` so an oversized stream is never buffered whole. */
async function readCappedBody(body: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new PayloadTooLargeSignal();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function requireTeamManager(ctx: AuthContext): string {
  if (!canManageTeamSettings(ctx)) throw new ForbiddenError("Admin access required");
  if (!ctx.teamId) throw new ValidationError("No active team");
  return ctx.teamId;
}

function tooLarge(): Response {
  return jsonResponse({ error: "payload_too_large", maxBytes: MAX_TEAM_LOGO_BYTES }, 413);
}

/** Time-ordered and unique even for two uploads in the same millisecond. Brand logos version the same way. */
export function newTeamLogoVersion(): string {
  return `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
}

export function createTeamLogoHandlers(pool: TeamLogoPool, injectedStorage?: TeamLogoStorage) {
  // Resolved per request so mounting the routes never requires a configured storage backend.
  const store = (): TeamLogoStorage => injectedStorage ?? getStorageDriver();

  /** Best-effort: an orphaned old version is never served (GET follows `logo_url`), only wasted bytes. */
  async function deleteBlobs(teamId: string, keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      try {
        await store().delete(key);
      } catch (err) {
        log.warn("Failed to delete a replaced team logo", {
          team_id: teamId,
          key,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  async function handleUploadLogo(req: Request, ctx: AuthContext): Promise<Response> {
    const teamId = requireTeamManager(ctx);

    const contentType = req.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!(TEAM_LOGO_CONTENT_TYPES as readonly string[]).includes(contentType)) {
      throw new ValidationError(`Team logo must be ${TEAM_LOGO_CONTENT_TYPES.join(" or ")}`, {
        contentType: "unsupported media type",
      });
    }
    if (Number(req.headers.get("Content-Length") ?? 0) > MAX_TEAM_LOGO_BYTES) return tooLarge();
    if (!req.body) throw new ValidationError("Request body required");

    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = await readCappedBody(req.body, MAX_TEAM_LOGO_BYTES);
    } catch (err) {
      if (err instanceof PayloadTooLargeSignal) return tooLarge();
      throw err;
    }
    const image = sniffTeamLogo(bytes);
    if (!image || image.contentType !== contentType) {
      throw new ValidationError(`Team logo must be a ${contentType} image`, { body: "not a supported image" });
    }
    if (
      image.width < 1 ||
      image.height < 1 ||
      image.width > MAX_TEAM_LOGO_DIMENSION ||
      image.height > MAX_TEAM_LOGO_DIMENSION
    ) {
      throw new ValidationError(`Team logo must be at most ${MAX_TEAM_LOGO_DIMENSION}×${MAX_TEAM_LOGO_DIMENSION} px`, {
        body: "image dimensions out of range",
      });
    }

    const version = newTeamLogoVersion();
    const key = buildTeamLogoKey(teamId, version);
    await store().put(key, new Blob([bytes]).stream(), {
      contentType: image.contentType,
      sizeBytes: bytes.byteLength,
    });

    const logoUrl = buildTeamLogoUrl(teamId, version);
    let previousUrl: string | null;
    const client = await pool.connect().catch(async (err: unknown) => {
      // No connection, so nothing points at the new version: drop it.
      await deleteBlobs(teamId, [key]);
      throw err;
    });
    try {
      await client.query("BEGIN");
      // Users row first, then the team row: the order account deletion takes them.
      const active = await client.query(accountWriteEligibleUserSql("$1", "share"), [ctx.userId]);
      if (!active.rows[0]) throw new UnauthorizedError("User not found");
      const team = await client.query<{ logo_url: string | null }>(
        "SELECT logo_url FROM teams WHERE id = $1 FOR UPDATE",
        [teamId],
      );
      if (!team.rows[0]) throw new NotFoundError("Team", teamId);
      previousUrl = team.rows[0].logo_url;
      await client.query("UPDATE teams SET logo_url = $1 WHERE id = $2", [logoUrl, teamId]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      // The new version was never published; the live logo still points at its own key.
      await deleteBlobs(teamId, [key]);
      throw err;
    } finally {
      client.release();
    }

    await deleteBlobs(
      teamId,
      teamLogoKeysForUrl(teamId, previousUrl).filter((previousKey) => previousKey !== key),
    );
    return jsonResponse({ logo_url: logoUrl });
  }

  async function handleDeleteLogo(_req: Request, ctx: AuthContext): Promise<Response> {
    const teamId = requireTeamManager(ctx);
    // Clear the pointer first and delete the bytes after commit: GET follows
    // `logo_url`, so the removed logo stops being served at once, and a failed
    // storage delete leaves only an unreachable orphan.
    let previousUrl: string | null;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const team = await client.query<{ logo_url: string | null }>(
        "SELECT logo_url FROM teams WHERE id = $1 FOR UPDATE",
        [teamId],
      );
      if (!team.rows[0]) throw new NotFoundError("Team", teamId);
      previousUrl = team.rows[0].logo_url;
      await client.query("UPDATE teams SET logo_url = NULL WHERE id = $1", [teamId]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    await deleteBlobs(teamId, teamLogoKeysForUrl(teamId, previousUrl));
    return jsonResponse({ logo_url: null });
  }

  async function handleGetLogo(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const teamId = url.pathname.match(TEAM_LOGO_ROUTE_PATH)?.[1]?.toLowerCase();
    if (!teamId) throw new ValidationError("Invalid team id");

    // The DB pointer decides what exists: a removed logo or an orphaned old
    // version is never served, even while its bytes still sit in storage.
    const team = await pool.query<{ logo_url: string | null }>("SELECT logo_url FROM teams WHERE id = $1", [teamId]);
    const logoUrl = team.rows[0]?.logo_url ?? null;
    const version = parseTeamLogoVersion(teamId, logoUrl);
    if (!version) throw new NotFoundError("team logo", teamId);

    // Versioned key first; a logo uploaded before versioned keys lives at the legacy key.
    let found: { key: string; size: number } | null = null;
    for (const key of teamLogoKeysForUrl(teamId, logoUrl)) {
      const head = await store().head(key);
      if (head) {
        found = { key, size: head.size };
        break;
      }
    }
    if (!found || found.size > MAX_TEAM_LOGO_BYTES) throw new NotFoundError("team logo", teamId);

    // Label the bytes by what they are, not by storage metadata (the local
    // driver does not keep a content type): only a WebP or PNG is ever served.
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = await readCappedBody(await store().getStream(found.key), MAX_TEAM_LOGO_BYTES);
    } catch (err) {
      if (err instanceof PayloadTooLargeSignal) throw new NotFoundError("team logo", teamId);
      throw err;
    }
    const image = sniffTeamLogo(bytes);
    if (!image) throw new NotFoundError("team logo", teamId);

    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": image.contentType,
        "Content-Length": String(bytes.byteLength),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        // Short and revalidated, never immutable: a logo can be removed, and a
        // member whose session still holds its URL must see that within minutes
        // (the 404 falls back to Awesomic). `private` keeps shared caches from
        // serving a removed or account-deleted logo.
        "Cache-Control": "private, max-age=300, must-revalidate",
      },
    });
  }

  return { handleUploadLogo, handleDeleteLogo, handleGetLogo };
}
