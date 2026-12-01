import { isValidUUID } from "@/shared/index.ts";

const IMPORT_UPLOAD_WRITE_PATH = /^\/uploads\/imports\/[a-f0-9-]{36}\/(init|complete)$/;

/**
 * Upload init and completion are one authenticated batch lifecycle and have
 * their own size/count bounds. Keep only those exact POST routes out of the
 * shared per-IP mutation bucket. Exact authenticated cancellation must also
 * remain available to release one of the user's five active upload slots.
 * Chunk PUT has its own authenticated limiter; malformed lookalikes and
 * ordinary file deletion remain globally limited.
 */
export function bypassesGlobalUploadMutationRateLimit(method: string, pathname: string): boolean {
  if (method === "POST" && (pathname === "/files/upload-init" || IMPORT_UPLOAD_WRITE_PATH.test(pathname))) return true;
  if (method !== "POST" && method !== "DELETE") return false;
  const match = pathname.match(
    method === "POST" ? /^\/files\/([^/]+)\/upload-chunks\/complete$/ : /^\/files\/([^/]+)\/upload-chunks$/,
  );
  return Boolean(match?.[1] && isValidUUID(match[1]));
}
