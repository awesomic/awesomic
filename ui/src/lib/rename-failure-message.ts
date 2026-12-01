import { ApiError } from "@/api/client";

/**
 * What a refused rename tells the person: the server's own sentence when it refused on purpose (a
 * 4xx: a Talent task the Marketplace can't rename yet, a brief being sent, a title too long), the
 * caller's fallback for anything else, where only "try again" is honest.
 */
export function renameFailureMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError && error.kind === "http" && error.status >= 400 && error.status < 500
    ? error.message
    : fallback;
}
