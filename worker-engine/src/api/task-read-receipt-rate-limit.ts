import { isValidUUID } from "@/shared/index.ts";

/** Authenticated users normally send four visible receipt heartbeats/minute. */
export const TASK_READ_RECEIPT_USER_MAX_REQUESTS_PER_MINUTE = 20;
/** Preserve the existing per-IP mutation ceiling without consuming its bucket. */
export const TASK_READ_RECEIPT_PREAUTH_IP_MAX_REQUESTS_PER_MINUTE = 60;

/**
 * Read receipts have their own authenticated user-and-task limit. Keep only
 * this exact UUID route out of the shared per-IP mutation bucket; malformed
 * lookalikes remain protected by that global limit.
 */
export function bypassesGlobalMutationRateLimit(method: string, pathname: string): boolean {
  const match = pathname.match(/^\/tasks\/([^/]+)\/read$/);
  return method === "POST" && Boolean(match?.[1] && isValidUUID(match[1]));
}
