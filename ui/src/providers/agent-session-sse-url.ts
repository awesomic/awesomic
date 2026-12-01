/**
 * SSE connection URL for the v2 chat stream.
 *
 * Pure + relative-imports-only so `bun test` resolves it without the `@/`
 * alias flake (AGENTS.md § Conditional gotchas) — the provider that consumes it pulls in
 * `@/api/*`, which bun test can't resolve in isolation.
 */

const API_BASE = import.meta.env.VITE_API_URL || "/api";

/**
 * Resume point carried on a manual reconnect. A rebuilt EventSource can't set
 * the `Last-Event-ID` header, so without this the backend replays the whole
 * transcript from seq 0 on every reconnect — on a heavy session the replay
 * can't finish within the proxy window, the connection is cut, and the chat
 * loops forever on the skeleton. Must match the backend query-param name.
 */
export const RESUME_SEQ_QUERY_PARAM = "after_seq";

export function defaultSseUrl(sessionId: string, token: string | null, afterSeq: number): string {
  // EventSource cannot set Authorization headers, so we forward the token as
  // ?access_token=… — backend auth middleware accepts this (see
  // worker-engine/src/api/middleware/auth.ts extractBearerToken).
  const u = new URL(`${API_BASE}/agent/sessions/${encodeURIComponent(sessionId)}/events`, window.location.origin);
  if (token) u.searchParams.set("access_token", token);
  if (afterSeq > 0) u.searchParams.set(RESUME_SEQ_QUERY_PARAM, String(afterSeq));
  return u.toString();
}

/**
 * A cheap, viewer-guarded read on the session, used only to learn why a stream
 * failed (401/403/404). The events URL itself would start another replay. It
 * is a plain JSON route, so the token rides the Authorization header: the
 * `?access_token=` query is only for EventSource, which cannot set headers.
 */
export function defaultSessionProbeRequest(
  sessionId: string,
  token: string | null,
): { url: string; headers: Record<string, string> } {
  const u = new URL(`${API_BASE}/agent/sessions/${encodeURIComponent(sessionId)}/project`, window.location.origin);
  return { url: u.toString(), headers: token ? { Authorization: `Bearer ${token}` } : {} };
}
