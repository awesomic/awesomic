/**
 * CORS middleware.
 * Validates request Origin against a configurable allowlist.
 */

import { DEFAULT_CORS_ORIGINS } from "@/shared/config.ts";

let allowedOrigins: Set<string> = new Set(DEFAULT_CORS_ORIGINS);

/**
 * The current set of allowed origins (read-only view for URL validation).
 * Updated by `initCors()` at startup.
 */
export { allowedOrigins as ALLOWED_ORIGINS };

/**
 * Initialize CORS with the allowed origins from config.
 */
export function initCors(origins: string[]): void {
  allowedOrigins = new Set(origins);
}

const CORS_COMMON_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, Idempotency-Key, If-Match, X-Request-ID, X-Video-Source-Receipt, X-QR-Poll-Secret, X-Brief-Plan-Version",
  // The bulk-download route reports how many files it wrote and how many it
  // skipped in headers, not in the body — the body is the archive. Without
  // exposing them, a cross-origin caller (the desktop and iOS shells) reads
  // `null` and the "2 links had nothing to download" notice never appears.
  // `Content-Disposition` carries the archive's `<project>-files.zip` name.
  "Access-Control-Expose-Headers": "X-Request-ID, Content-Disposition, X-Archive-File-Count, X-Archive-Skipped-Count",
  "Access-Control-Max-Age": "86400",
  "Access-Control-Allow-Credentials": "true",
};

/** Whether `origin` is an exact entry of the CORS allowlist. */
export function isAllowedCorsOrigin(origin: string): boolean {
  return allowedOrigins.has(origin);
}

function getAllowedOrigin(origin: string | null): string | null {
  if (!origin) return null;
  if (allowedOrigins.has(origin)) return origin;
  return null;
}

/**
 * Handle CORS preflight request (OPTIONS).
 * Returns a 204 response with CORS headers.
 */
export function handlePreflight(req: Request): Response {
  const origin = req.headers.get("Origin");
  const matched = getAllowedOrigin(origin);
  const headers: Record<string, string> = { ...CORS_COMMON_HEADERS };
  if (matched) {
    headers["Access-Control-Allow-Origin"] = matched;
  }
  return new Response(null, {
    status: 204,
    headers,
  });
}

/**
 * Apply CORS headers to an existing Response.
 */
export function applyCors(response: Response, req?: Request): Response {
  const newHeaders = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_COMMON_HEADERS)) {
    newHeaders.set(key, value);
  }

  const origin = req?.headers.get("Origin") ?? null;
  const matched = getAllowedOrigin(origin);
  if (matched) {
    newHeaders.set("Access-Control-Allow-Origin", matched);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}

/**
 * Check if request is a CORS preflight.
 */
export function isPreflight(req: Request): boolean {
  return req.method === "OPTIONS";
}
