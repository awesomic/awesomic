// Mirrors MAX_PROMPT_ATTACHMENTS in worker-engine/src/api/routes/agent-message.ts —
// the backend rejects a send over this count, so composers block it client-side
// with a clear message instead of letting the request fail.
export const MAX_PROMPT_ATTACHMENTS = 40;
export const ATTACHMENT_LIMIT_MESSAGE = `You can attach up to ${MAX_PROMPT_ATTACHMENTS} files.`;
/** Bound concurrent uploads so a large batch doesn't crawl one round-trip at a time. */
export const UPLOAD_CONCURRENCY = 5;

/**
 * Clamp an incoming batch of files to the slots still free under `max`.
 * `clamped` is true when at least one file was dropped because the limit was
 * reached — the caller surfaces a message in that case.
 */
export function clampIncomingFiles<T>(
  currentCount: number,
  incoming: T[],
  max: number,
): { accepted: T[]; clamped: boolean } {
  const remaining = Math.max(0, max - currentCount);
  const accepted = incoming.slice(0, remaining);
  return { accepted, clamped: accepted.length < incoming.length };
}
