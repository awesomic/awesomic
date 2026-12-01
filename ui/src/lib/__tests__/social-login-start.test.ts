import { describe, expect, it } from "bun:test";
import { buildDirectSocialStartUrl, buildSocialStartUrl } from "../social-login-start";

describe("buildSocialStartUrl", () => {
  it("targets the broker /start route with the provider as a path segment and an encoded return_to", () => {
    expect(buildSocialStartUrl("google", "/recents")).toBe("/api/auth/social/google/start?return_to=%2Frecents");
    // A return_to that carries its own query survives as a single encoded param,
    // never leaking its `?`/`&`/`=` into the start URL.
    expect(buildSocialStartUrl("linkedin", "/new?prompt=hi")).toBe(
      "/api/auth/social/linkedin/start?return_to=%2Fnew%3Fprompt%3Dhi",
    );
  });

  it("never emits an off-origin or traversal return_to as an off-site link", () => {
    for (const evil of [
      "https://evil.com/phish",
      "//evil.com",
      "/\\evil.com",
      "/%2F%2Fevil.com",
      "../../etc/passwd",
      "/oauth/authorize#x",
    ]) {
      const url = buildSocialStartUrl("google", evil);
      expect(url).not.toContain("evil.com");
      expect(url).not.toContain("passwd");
      // Falls back to the standard same-origin post-login destination.
      expect(url).toBe("/api/auth/social/google/start?return_to=%2F");
    }
  });

  it("keeps a valid path when only the query contains a malformed escape", () => {
    expect(buildSocialStartUrl("google", "/oauth/authorize?state=%ZZ")).toBe(
      "/api/auth/social/google/start?return_to=%2Foauth%2Fauthorize%3Fstate%3D%25ZZ",
    );
  });
});

describe("buildDirectSocialStartUrl", () => {
  it("targets the direct provider route and preserves the shared return_to encoding", () => {
    expect(buildDirectSocialStartUrl("google", "/recents")).toBe("/api/auth/google/start?return_to=%2Frecents");
    expect(buildDirectSocialStartUrl("linkedin", "/new?prompt=hi")).toBe(
      "/api/auth/linkedin/start?return_to=%2Fnew%3Fprompt%3Dhi",
    );
  });

  it("uses the same safe fallback as the broker builder", () => {
    expect(buildDirectSocialStartUrl("facebook", "https://evil.com/phish")).toBe(
      "/api/auth/facebook/start?return_to=%2F",
    );
  });
});
