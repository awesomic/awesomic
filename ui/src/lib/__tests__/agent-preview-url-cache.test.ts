import { beforeEach, describe, expect, it, mock } from "bun:test";

// Mock the discovery API before importing the module under test so its
// `@/api/artifact-discovery` import resolves to our controllable stub.
let discoverCalls = 0;
let discoverImpl: (sessionId: string) => Promise<{ preferredPath: string | null }>;

// Spread the real module: `mock.module` is process-global with no undo, so a
// stub that lists one of this module's 11 exports hands every other file in
// the run a namespace missing the rest.
const realArtifactDiscovery = await import("../../api/artifact-discovery");
mock.module("@/api/artifact-discovery", () => ({
  ...realArtifactDiscovery,
  discoverArtifacts: (sessionId: string) => {
    discoverCalls += 1;
    return discoverImpl(sessionId);
  },
}));

const { agentPreviewCacheKey, cachedAgentPreviewUrl, loadAgentPreviewUrl, resetAgentPreviewUrlCache } = await import(
  "../agent-preview-url-cache"
);

beforeEach(() => {
  discoverCalls = 0;
  discoverImpl = async () => ({ preferredPath: "index.html" });
  resetAgentPreviewUrlCache();
});

describe("agentPreviewCacheKey", () => {
  it("keys by session id and trimmed preview version, defaulting to 'current'", () => {
    expect(agentPreviewCacheKey("sess", "v2")).toBe("sess:v2");
    expect(agentPreviewCacheKey("sess", "  v2  ")).toBe("sess:v2");
    expect(agentPreviewCacheKey("sess", null)).toBe("sess:current");
    expect(agentPreviewCacheKey("sess", "   ")).toBe("sess:current");
  });
});

describe("cachedAgentPreviewUrl", () => {
  it("returns undefined for a null session and before anything is loaded", () => {
    expect(cachedAgentPreviewUrl(null, null)).toBeUndefined();
    expect(cachedAgentPreviewUrl("sess", null)).toBeUndefined();
  });

  it("returns the resolved URL synchronously after a successful load", async () => {
    const url = await loadAgentPreviewUrl("sess", null);
    expect(url).toContain("index.html");
    expect(cachedAgentPreviewUrl("sess", null)).toBe(url);
  });
});

describe("loadAgentPreviewUrl", () => {
  it("builds the session file URL when discovery has a preferred path", async () => {
    discoverImpl = async () => ({ preferredPath: "pages/Home/index.html" });
    const url = await loadAgentPreviewUrl("sess", null);
    expect(url).toContain("/api/agent/sessions/sess/files/pages/Home/index.html");
  });

  it("dedupes concurrent loads of the same key behind one discovery call", async () => {
    let resolveDiscovery: (value: { preferredPath: string | null }) => void = () => {};
    discoverImpl = () =>
      new Promise((resolve) => {
        resolveDiscovery = resolve;
      });

    const first = loadAgentPreviewUrl("sess", null);
    const second = loadAgentPreviewUrl("sess", null);
    resolveDiscovery({ preferredPath: "index.html" });
    const [a, b] = await Promise.all([first, second]);

    expect(discoverCalls).toBe(1);
    expect(a).toBe(b);
  });

  it("caches null when discovery returns no preferred path", async () => {
    discoverImpl = async () => ({ preferredPath: null });
    const url = await loadAgentPreviewUrl("sess", null);
    expect(url).toBeNull();
    // Cached as a definite null (not 'unknown'), so consumers don't re-fetch.
    expect(cachedAgentPreviewUrl("sess", null)).toBeNull();
  });

  it("returns null without caching when discovery rejects, then retries", async () => {
    discoverImpl = () => Promise.reject(new Error("boom"));
    const url = await loadAgentPreviewUrl("sess", null);
    expect(url).toBeNull();
    expect(cachedAgentPreviewUrl("sess", null)).toBeUndefined();

    discoverImpl = async () => ({ preferredPath: "recovered.html" });
    const recovered = await loadAgentPreviewUrl("sess", null);
    expect(recovered).toContain("recovered.html");
    expect(discoverCalls).toBe(2);
  });

  it("re-fetches after the in-flight promise settles (single-flight, not permanent lock)", async () => {
    await loadAgentPreviewUrl("sess", "v1");
    await loadAgentPreviewUrl("sess", "v2");
    expect(discoverCalls).toBe(2);
  });
});
