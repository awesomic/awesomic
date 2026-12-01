import { discoverArtifacts } from "@/api/artifact-discovery";
// Relative import for the sibling lib: the `@/` alias flakes under `bun test` (AGENTS.md § Conditional gotchas).
import { appendPreviewVersion, buildAgentSessionFileUrl } from "./agent-session-file-url";

/**
 * Resolves and caches the preview URL for a v2 agent session's artifact.
 *
 * Extracted from `GenerationCard.tsx` (PR #387) so the cache + single-flight
 * dedup logic — shared across every card that renders the same session — is
 * unit-testable without mounting React (AGENTS.md § Large-file rule).
 *
 * The cache is keyed by `(agentSessionId, previewVersion)`:
 *   - `cachedAgentPreviewUrl` returns `undefined` when nothing is cached yet,
 *     or the cached `string | null` once resolution has completed.
 *   - `loadAgentPreviewUrl` resolves via `discoverArtifacts`, deduping
 *     concurrent callers behind one in-flight promise per key, and caches the
 *     result (URL when a preferred path exists, `null` when discovery
 *     authoritatively has no preview). Transient failures resolve to `null`
 *     for display callers but are deliberately not cached as absence, so a
 *     later render can retry discovery without producing an unhandled rejection.
 */
const agentPreviewUrlCache = new Map<string, string | null>();
const agentPreviewUrlPromises = new Map<string, Promise<string | null>>();

export function agentPreviewCacheKey(agentSessionId: string, previewVersion: string | null | undefined): string {
  return `${agentSessionId}:${previewVersion?.trim() || "current"}`;
}

export function cachedAgentPreviewUrl(
  agentSessionId: string | null,
  previewVersion: string | null | undefined,
): string | null | undefined {
  if (!agentSessionId) return undefined;
  const cacheKey = agentPreviewCacheKey(agentSessionId, previewVersion);
  if (!agentPreviewUrlCache.has(cacheKey)) return undefined;
  return agentPreviewUrlCache.get(cacheKey) ?? null;
}

export function loadAgentPreviewUrl(
  agentSessionId: string,
  previewVersion: string | null | undefined,
): Promise<string | null> {
  const cacheKey = agentPreviewCacheKey(agentSessionId, previewVersion);
  const existing = agentPreviewUrlPromises.get(cacheKey);
  if (existing) return existing;
  const pending = discoverArtifacts(agentSessionId)
    .then((discovery) => {
      const nextUrl = discovery.preferredPath
        ? appendPreviewVersion(buildAgentSessionFileUrl(agentSessionId, discovery.preferredPath), previewVersion)
        : null;
      agentPreviewUrlCache.set(cacheKey, nextUrl);
      return nextUrl;
    })
    .catch(() => null)
    .finally(() => {
      agentPreviewUrlPromises.delete(cacheKey);
    });
  agentPreviewUrlPromises.set(cacheKey, pending);
  return pending;
}

/** Test-only: clears both the resolved cache and any in-flight promises. */
export function resetAgentPreviewUrlCache(): void {
  agentPreviewUrlCache.clear();
  agentPreviewUrlPromises.clear();
}
