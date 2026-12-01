import type { AgentEventEnvelope } from "@/api/agent-session";

export function pickArtifactAtRange(
  envelopes: readonly AgentEventEnvelope[],
  fromSeq: number,
  toSeq: number,
): string | null {
  let best: { path: string; seq: number } | null = null;
  for (const env of envelopes) {
    if (env.seq < fromSeq || env.seq >= toSeq) continue;
    if (env.content.type !== "file_write") continue;
    const payload = env.content;
    if (payload.deletedAt) continue;
    if (!payload.path.toLowerCase().endsWith(".html")) continue;
    if (!best || env.seq > best.seq) best = { path: payload.path, seq: env.seq };
  }
  return best?.path ?? null;
}

/**
 * Sentinel generation for comments that predate version-scoped visibility
 * (backfilled by migration 131). They have no real generation, so they stay
 * visible on every version — preserving the old "show on all" behavior.
 */
export const LEGACY_COMMENT_VERSION = 0;

/**
 * Whether a comment belongs to the version currently being viewed. A comment's
 * `artifactVersion` is its 1-based generation number; the legacy sentinel (0)
 * matches every generation; null/unstamped comments are treated as version 1.
 */
export function commentMatchesVersion(commentVersion: number | null | undefined, activeVersion: number): boolean {
  if (commentVersion === LEGACY_COMMENT_VERSION) return true;
  return (commentVersion ?? 1) === activeVersion;
}

/**
 * Whether a comment shows on the version being viewed. A comment on a passage of
 * a document follows its passage through every version (it is found again by its
 * text); a pin on a page belongs to the generation it was left on.
 */
export function commentVisibleOnVersion(
  comment: { anchorQuote?: string | null; artifactVersion: number | null | undefined },
  activeVersion: number,
): boolean {
  if (comment.anchorQuote != null) return true;
  return commentMatchesVersion(comment.artifactVersion, activeVersion);
}

export function formatRelativeShort(iso: string, now: Date = new Date()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const diffMs = now.getTime() - t;
  const sec = Math.max(1, Math.round(diffMs / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.round(hr / 24);
  return `${day}d ago`;
}
