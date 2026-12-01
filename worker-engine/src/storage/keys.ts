/**
 * Path scheme builder — the ONE source of truth for how we address files in
 * any backend.
 *
 * Scheme (FINAL-PLAN §3.2.4):
 *   teams/{team_id}/projects/{project_id}/files/{file_id}/v{version}{ext}
 *
 * Tenancy is encoded in the key so a leaked signed URL is single-purpose.
 * `v{n}` is the version; the DB pointer (`project_files.current_version_id`)
 * is the "latest" alias (no filesystem symlink).
 */

import { extname } from "node:path";

export interface BuildFileKeyArgs {
  teamId: string;
  projectId: string;
  fileId: string;
  versionNumber: number;
  /** Original filename used ONLY for its extension — any traversal bits are stripped. */
  originalName: string;
}

export function buildFileKey({ teamId, projectId, fileId, versionNumber, originalName }: BuildFileKeyArgs): string {
  const ext = sanitizeExtension(extname(originalName));
  return `teams/${teamId}/projects/${projectId}/files/${fileId}/v${versionNumber}${ext}`;
}

/**
 * Defence-in-depth: even though `extname` strips path separators, some
 * filenames carry null bytes, slashes inside the extension ("tar.gz\0evil"),
 * or leading dots. Keep the character class conservative.
 */
export function sanitizeExtension(ext: string): string {
  if (!ext) return "";
  // REJECT (don't strip) if the input carries any suspicious characters.
  // Stripping would let `.png\0evil` or `.png/evil` become `.pngevil` — a
  // plausible-looking but attacker-controlled extension.
  if (/[\0\r\n/\\\s]/.test(ext)) return "";
  if (!ext.startsWith(".")) return "";
  // Allow alphanumerics + one optional inner dot (for .tar.gz style).
  if (!/^\.[a-zA-Z0-9]+(\.[a-zA-Z0-9]+)?$/.test(ext)) return "";
  // Clamp length — legitimate extensions are short.
  if (ext.length > 16) return "";
  return ext.toLowerCase();
}

/** Regex for validating a key shape — used by route-layer defence-in-depth. */
export const FILE_KEY_REGEX =
  /^teams\/[a-f0-9-]{36}\/projects\/[a-f0-9-]{36}\/files\/[a-f0-9-]{36}\/v\d+(\.[a-z0-9.]+)?$/;

export interface BuildVideoAssetKeyArgs {
  teamId: string;
  videoProjectId: string;
  assetId: string;
  /** Original filename used ONLY for its extension — any traversal bits are stripped. */
  originalName: string;
}

/**
 * Video Studio asset key. Assets are immutable per `asset_id` — no `v{n}`
 * version segment (a regenerated keyframe/clip is a new asset row).
 */
export function buildVideoAssetKey({ teamId, videoProjectId, assetId, originalName }: BuildVideoAssetKeyArgs): string {
  const ext = sanitizeExtension(extname(originalName));
  return `teams/${teamId}/video-projects/${videoProjectId}/assets/${assetId}${ext}`;
}

export const VIDEO_ASSET_KEY_REGEX =
  /^teams\/[a-f0-9-]{36}\/video-projects\/[a-f0-9-]{36}\/assets\/[a-f0-9-]{36}(\.[a-z0-9.]+)?$/;

/**
 * User-scoped avatar key. Single canonical path per user — uploads overwrite.
 * Cache-busting is done at the URL layer (`avatar_url = /api/users/:id/avatar?v=<ts>`),
 * not at the storage key, so we never accumulate orphan blobs.
 *
 * Always `.webp` because the UI client resizes/encodes to WebP before upload
 * (see `ui/src/utils/resize-image.ts`).
 */
export function buildUserAvatarKey(userId: string): string {
  return `users/${userId}/avatar.webp`;
}

export const USER_AVATAR_KEY_REGEX = /^users\/[a-f0-9-]{36}\/avatar\.webp$/;

/**
 * Team logo storage (custom branding). Every upload writes a new key carrying
 * its version, so a failed replace never touches the live logo and the GET
 * handler can never serve bytes that `teams.logo_url` no longer points at.
 * `teams.logo_url = /api/teams/:id/logo?v=<version>` is the only pointer; the
 * key is always derived from it. The bytes are a WebP or PNG raster (the UI
 * rasterizes PNG/JPEG/SVG/WebP before upload), never SVG markup.
 */
export const TEAM_LOGO_VERSION_SOURCE = "[0-9a-f-]{1,64}";
const TEAM_LOGO_VERSION_REGEX = new RegExp(`^${TEAM_LOGO_VERSION_SOURCE}$`);

export function buildTeamLogoKey(teamId: string, version: string): string {
  if (!TEAM_LOGO_VERSION_REGEX.test(version)) throw new Error("invalid team logo version");
  return `teams/${teamId}/logo-${version}`;
}

/** The single unversioned key logos uploaded before versioned keys were written to. */
export function buildLegacyTeamLogoKey(teamId: string): string {
  return `teams/${teamId}/logo.webp`;
}

export function buildTeamLogoUrl(teamId: string, version: string): string {
  return `/api/teams/${teamId}/logo?v=${version}`;
}

/** The version a stored `teams.logo_url` points at, or null when it is not this team's logo URL. */
export function parseTeamLogoVersion(teamId: string, logoUrl: string | null): string | null {
  if (!logoUrl) return null;
  const prefix = `/api/teams/${teamId}/logo?v=`;
  if (!logoUrl.startsWith(prefix)) return null;
  const version = logoUrl.slice(prefix.length);
  return TEAM_LOGO_VERSION_REGEX.test(version) ? version : null;
}

/**
 * Every key that may hold the bytes for `logoUrl`, newest layout first: the
 * versioned key, then the legacy key (a logo from before versioned keys has a
 * `?v=` too, but its bytes live at the legacy key).
 */
export function teamLogoKeysForUrl(teamId: string, logoUrl: string | null): string[] {
  if (!logoUrl) return [];
  const version = parseTeamLogoVersion(teamId, logoUrl);
  return version ? [buildTeamLogoKey(teamId, version), buildLegacyTeamLogoKey(teamId)] : [];
}

export interface BuildForumAttachmentKeyArgs {
  postId: string;
  attachmentId: string;
  originalName: string;
}

export function buildForumAttachmentKey({ postId, attachmentId, originalName }: BuildForumAttachmentKeyArgs): string {
  const ext = sanitizeExtension(extname(originalName));
  return `forum/posts/${postId}/attachments/${attachmentId}/file${ext}`;
}

export const FORUM_ATTACHMENT_KEY_REGEX =
  /^forum\/posts\/[a-f0-9-]{36}\/attachments\/[a-f0-9-]{36}\/file(\.[a-z0-9.]+)?$/;

export interface BuildForumCommentAttachmentKeyArgs {
  commentId: string;
  attachmentId: string;
  originalName: string;
}

export function buildForumCommentAttachmentKey({
  commentId,
  attachmentId,
  originalName,
}: BuildForumCommentAttachmentKeyArgs): string {
  const ext = sanitizeExtension(extname(originalName));
  return `forum/comments/${commentId}/attachments/${attachmentId}/file${ext}`;
}

export const FORUM_COMMENT_ATTACHMENT_KEY_REGEX =
  /^forum\/comments\/[a-f0-9-]{36}\/attachments\/[a-f0-9-]{36}\/file(\.[a-z0-9.]+)?$/;

/** The version shape a brand logo key carries (AWE-244); account deletion reads keys back with it. */
export const BRAND_LOGO_VERSION_SOURCE = "[0-9a-f-]{1,64}";
const BRAND_LOGO_VERSION_REGEX = new RegExp(`^${BRAND_LOGO_VERSION_SOURCE}$`);

/**
 * The brand logo a team found on its own site (AWE-244).
 *
 * The bytes are the ones the crawler downloaded, never a hotlink to the
 * client's site: the app serves them from Studio's origin, so the client's
 * domain never appears in the page source or in the build's brief.
 *
 * The version is part of the key and of the URL, so a new lookup never
 * overwrites the logo a saved brand already points at.
 */
export function buildBrandLogoKey(teamId: string, version: string): string {
  if (!BRAND_LOGO_VERSION_REGEX.test(version)) throw new Error("invalid brand logo version");
  return `teams/${teamId}/brand/logo-${version}`;
}

/** The Studio URL that serves a team's brand logo. */
export function buildBrandLogoUrl(teamId: string, version: string): string {
  return `/api/teams/${teamId}/brand-logo?v=${version}`;
}

/** The version a URL's `v` parameter carries, or null when it is not a version. */
export function parseBrandLogoVersion(version: string | null): string | null {
  if (!version) return null;
  return BRAND_LOGO_VERSION_REGEX.test(version) ? version : null;
}

/** The version a stored brand logo URL points at, or null when it is not this team's logo URL. */
export function parseTeamBrandLogoVersion(teamId: string, logoUrl: string | null): string | null {
  if (!logoUrl) return null;
  const prefix = `/api/teams/${teamId}/brand-logo?v=`;
  if (!logoUrl.startsWith(prefix)) return null;
  return parseBrandLogoVersion(logoUrl.slice(prefix.length));
}
