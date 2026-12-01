/**
 * Private live-preview links for a Trend's frozen copy.
 *
 * Only the item's submitter and platform admins get one (`POST
 * /trends/:id/preview-link`). The link carries a short-lived signed token in
 * its path, because the preview iframe runs `sandbox="allow-scripts"` with an
 * opaque origin: the session cookie is never sent on its sub-resource
 * requests, so the token has to travel in the URL the page's relative
 * references inherit (`/artifacts/gallery-preview/<token>/<file>`).
 *
 * The token is base64url JSON claims plus an HMAC-SHA256 over them, keyed by a
 * subkey derived from the worker's secret key material under its own domain
 * label — the same pattern chat-context receipts use. No new secret exists,
 * and a worker without key material refuses to issue or accept any token.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";
import {
  deriveSomicSecretSubkeyFromKeyMaterial,
  getSomicSecretEncryptionKeyStartupMaterial,
} from "@/secrets/key-material.ts";
import { isValidUUID } from "@/shared/index.ts";

const GALLERY_PREVIEW_TOKEN_PURPOSE = "gallery-preview" as const;
const GALLERY_PREVIEW_TOKEN_HKDF_INFO = "gallery-preview-token-v1";
export const GALLERY_PREVIEW_TOKEN_TTL_MS = 10 * 60 * 1000;
/** The artifact-route prefix a token URL lives under: `/artifacts/gallery-preview/<token>/<path>`. */
export const GALLERY_PREVIEW_ARTIFACT_PREFIX = "gallery-preview" as const;

interface GalleryPreviewClaims {
  purpose: typeof GALLERY_PREVIEW_TOKEN_PURPOSE;
  itemId: string;
  publishId: string;
  /** Who asked for the link; kept for audit, the gate does not re-check it. */
  userId: string;
  /** Expiry, epoch seconds. */
  exp: number;
}

type KeyState = { key: Buffer; error?: never } | { key?: never; error: Error };

const KEY_STATE: KeyState = loadKeyState();

function loadKeyState(): KeyState {
  try {
    return {
      key: deriveSomicSecretSubkeyFromKeyMaterial(
        getSomicSecretEncryptionKeyStartupMaterial(),
        GALLERY_PREVIEW_TOKEN_HKDF_INFO,
      ),
    };
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
}

/** The signing key; throws when the worker has no secret key material, so nothing is issued or accepted. */
export function galleryPreviewTokenKey(): Buffer {
  if (KEY_STATE.error) throw KEY_STATE.error;
  return KEY_STATE.key;
}

function sign(key: Uint8Array, body: string): Buffer {
  return createHmac("sha256", key).update(`${GALLERY_PREVIEW_TOKEN_HKDF_INFO}.${body}`).digest();
}

export function issueGalleryPreviewToken(key: Uint8Array, claims: Omit<GalleryPreviewClaims, "purpose">): string {
  const body = Buffer.from(
    JSON.stringify({
      purpose: GALLERY_PREVIEW_TOKEN_PURPOSE,
      itemId: claims.itemId,
      publishId: claims.publishId,
      userId: claims.userId,
      exp: claims.exp,
    }),
  ).toString("base64url");
  return `${body}.${sign(key, body).toString("base64url")}`;
}

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{1,2048}\.[A-Za-z0-9_-]{43}$/;

/** The token's claims when it is well-formed, signed by `key`, for this purpose, and not expired; else null. */
export function verifyGalleryPreviewToken(key: Uint8Array, token: string, nowMs: number): GalleryPreviewClaims | null {
  if (!TOKEN_SHAPE.test(token)) return null;
  const [body = "", signature = ""] = token.split(".");
  const expected = sign(key, body);
  const provided = Buffer.from(signature, "base64url");
  if (provided.byteLength !== expected.byteLength || !timingSafeEqual(provided, expected)) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const claims = raw as Record<string, unknown>;
  if (claims.purpose !== GALLERY_PREVIEW_TOKEN_PURPOSE) return null;
  const { itemId, publishId, userId, exp } = claims;
  if (typeof itemId !== "string" || !isValidUUID(itemId)) return null;
  if (typeof publishId !== "string" || !isValidUUID(publishId)) return null;
  if (typeof userId !== "string" || !isValidUUID(userId)) return null;
  if (typeof exp !== "number" || !Number.isInteger(exp) || exp * 1000 <= nowMs) return null;
  return { purpose: GALLERY_PREVIEW_TOKEN_PURPOSE, itemId, publishId, userId, exp };
}

/**
 * `<token>/<path>` out of an artifact-route path below `gallery-preview/`,
 * with `<path>` still URL-encoded exactly as it arrived. Null for any other shape.
 */
export function splitGalleryPreviewPath(relPath: string): { token: string; encodedPath: string } | null {
  const prefix = `${GALLERY_PREVIEW_ARTIFACT_PREFIX}/`;
  if (!relPath.startsWith(prefix)) return null;
  const rest = relPath.slice(prefix.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const token = rest.slice(0, slash);
  const encodedPath = rest.slice(slash + 1);
  return encodedPath ? { token, encodedPath } : null;
}

/**
 * Decode a URL-encoded file path exactly once and resolve it inside
 * `contentDir`, lexically: no `.`/`..`/empty segment, no backslash, no NUL, no
 * absolute path — checked after the single decode, so `%2e%2e` is `..` here.
 */
export function resolveGalleryPreviewContentPath(contentDir: string, encodedPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(encodedPath);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes("\0") || decoded.includes("\\") || isAbsolute(decoded)) return null;
  const segments = decoded.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  const root = resolve(contentDir);
  const filePath = resolve(root, decoded);
  return filePath.startsWith(root + sep) ? filePath : null;
}

/**
 * `resolveGalleryPreviewContentPath`, then the filesystem half: the file must
 * be a regular file whose real path stays inside the real content directory,
 * so a symlink in a frozen copy can never reach outside it.
 */
export async function confineGalleryPreviewFile(contentDir: string, encodedPath: string): Promise<string | null> {
  const filePath = resolveGalleryPreviewContentPath(contentDir, encodedPath);
  if (!filePath) return null;
  try {
    const [realRoot, realFile] = await Promise.all([realpath(contentDir), realpath(filePath)]);
    if (!realFile.startsWith(realRoot + sep)) return null;
    const stats = await lstat(realFile);
    return stats.isFile() ? realFile : null;
  } catch {
    return null;
  }
}
