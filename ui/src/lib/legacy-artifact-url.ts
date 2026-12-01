/**
 * URL builders for legacy (pre-v2-cutover) artifacts.
 *
 * Tasks created before the agentic-loop foundation (PR #364, 2026-05-19) have
 * no `agent_session` row, so the v2 chat-driven preview pipeline cannot serve
 * them. Their HTML output is, however, still on disk under
 * `/artifacts/<runId>/<phase>/` and exposed by the worker via two existing
 * endpoints:
 *
 *   GET  /api/artifacts/<runId>/<phase>/index.html  → bearer-gated HTML
 *   GET  /api/artifacts/<runId>/<phase>/archive.zip → bearer-gated ZIP of dir
 *
 * Consumers fetch these URLs from the parent with the current viewer's bearer
 * header/cookie and render only credential-free bytes into the generated iframe.
 */

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function buildBase(runId: string, phase: string, fileName: string): string {
  const path = `${API_BASE}/artifacts/${encodeURIComponent(runId)}/${encodeURIComponent(phase)}/${fileName}`;
  return path;
}

export function buildLegacyArtifactPreviewUrl(runId: string, phase: string): string {
  return buildBase(runId, phase, "index.html");
}

export function buildLegacyArtifactDownloadUrl(runId: string, phase: string): string {
  return buildBase(runId, phase, "archive.zip");
}
