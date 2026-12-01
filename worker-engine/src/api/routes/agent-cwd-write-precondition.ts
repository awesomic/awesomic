/**
 * Conditional writes for `PUT /agent/sessions/:id/files/<rel>`.
 *
 * A caller that read a file, changed it, and writes it back sends
 * `If-Match: "<sha256 hex of the bytes it read>"`. The route compares that with
 * the file's current bytes under its save lock and refuses with 412
 * `SESSION_FILE_CHANGED` when someone else (the agent, another member, another
 * pane) wrote the file in between, instead of silently overwriting them. A
 * write without the header keeps the route's plain last-writer-wins behavior.
 */

import { createHash } from "node:crypto";
import { ValidationError, WorkerError } from "@/shared/index.ts";

export const SESSION_FILE_CHANGED = "SESSION_FILE_CHANGED";

const IF_MATCH_HEADER = "If-Match";
const STRONG_SHA256_ETAG = /^"([0-9a-f]{64})"$/;

/** The `If-Match` content hash a write is conditional on, or null for an unconditional write. */
export function parseWriteIfMatch(req: Request): string | null {
  const raw = req.headers.get(IF_MATCH_HEADER);
  if (raw === null) return null;
  const match = STRONG_SHA256_ETAG.exec(raw.trim());
  if (!match?.[1]) throw new ValidationError(`${IF_MATCH_HEADER} must be one quoted sha256 hex digest`);
  return match[1];
}

/** Hex sha256 of a file's bytes — the value a reader sends back in `If-Match`. */
export function fileContentHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Refuse the write when the file's current bytes are not the ones the caller
 * read. `current` is null when the file is gone or unreadable, which never
 * matches: the caller read something that is no longer there.
 */
export function assertWritePrecondition(expected: string | null, current: Uint8Array | null): void {
  if (expected === null) return;
  if (current !== null && fileContentHash(current) === expected) return;
  throw sessionFileChangedError();
}

/** The 412 a conditional write gets when the file is no longer the bytes its caller read. */
export function sessionFileChangedError(): WorkerError {
  return new WorkerError(
    "This file changed since it was read. Read it again before saving.",
    SESSION_FILE_CHANGED,
    412,
  );
}
