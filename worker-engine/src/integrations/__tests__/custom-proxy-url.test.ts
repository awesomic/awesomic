import { describe, expect, test } from "bun:test";
import { customProxyCodexBaseUrl, customProxyEgressDomains, normalizeCustomProxyBaseUrl } from "../custom-proxy-url.ts";
import { CUSTOM_PROXY_BASE_URL_MAX_LENGTH } from "../provider-subscription-contract.ts";

describe("custom proxy URL trailing-dot names", () => {
  test("classifies a trailing-dot FQDN like its canonical name", () => {
    expect(normalizeCustomProxyBaseUrl("https://localhost./v1")).toEqual({ ok: false, reason: "invalid_hostname" });
    expect(normalizeCustomProxyBaseUrl("https://proxy.localhost.:8443")).toEqual({
      ok: false,
      reason: "invalid_hostname",
    });
    const ok = normalizeCustomProxyBaseUrl("https://proxy.example.com./base");
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.hostname).toBe("proxy.example.com");
  });
});

describe("normalizeCustomProxyBaseUrl", () => {
  test("accepts a public https root and keeps its path", () => {
    expect(normalizeCustomProxyBaseUrl("https://proxy.example.com")).toEqual({
      ok: true,
      baseUrl: "https://proxy.example.com",
      hostname: "proxy.example.com",
    });
    expect(normalizeCustomProxyBaseUrl("https://proxy.example.com:8443/gateway")).toMatchObject({
      ok: true,
      baseUrl: "https://proxy.example.com:8443/gateway",
    });
  });

  test("strips trailing slashes, surrounding whitespace, and lower-cases the host", () => {
    expect(normalizeCustomProxyBaseUrl("  HTTPS://Proxy.Example.COM/gateway///  ")).toMatchObject({
      ok: true,
      baseUrl: "https://proxy.example.com/gateway",
      hostname: "proxy.example.com",
    });
    expect(normalizeCustomProxyBaseUrl("https://proxy.example.com/")).toMatchObject({
      baseUrl: "https://proxy.example.com",
    });
  });

  test("rejects plain http to any host", () => {
    for (const raw of ["http://proxy.example.com", "http://8.8.8.8", "http://localhost:4000", "http://192.168.1.10"]) {
      expect(normalizeCustomProxyBaseUrl(raw)).toEqual({ ok: false, reason: "https_required" });
    }
  });

  test.each([
    "localhost:4000",
    "proxy.localhost",
    "127.0.0.1:8080",
    "10.1.2.3",
    "192.168.1.10:3000",
    "172.16.0.1",
    "172.31.255.254",
    "100.64.0.1",
    "100.127.255.254",
    "169.254.169.254",
    "169.254.10.10",
    "0.0.0.0",
    "224.0.0.1",
    "240.0.0.1",
    "192.0.2.1",
    "[::1]:4000",
    "[fc00::1]",
    "[fd12:3456::1]",
    "[::ffff:10.0.0.1]",
    "[2002::1]",
    "[fe80::1]",
    "[::]",
  ])("rejects the private or special-purpose host %s over https", (host) => {
    expect(normalizeCustomProxyBaseUrl(`https://${host}/gateway`)).toEqual({
      ok: false,
      reason: "invalid_hostname",
    });
  });

  test("accepts public IP literals and reports an IPv6 literal without brackets", () => {
    expect(normalizeCustomProxyBaseUrl("https://172.32.0.1")).toMatchObject({ ok: true, hostname: "172.32.0.1" });
    expect(normalizeCustomProxyBaseUrl("https://100.128.0.1")).toMatchObject({ ok: true, hostname: "100.128.0.1" });
    expect(normalizeCustomProxyBaseUrl("https://[2606:4700::1111]:8443/")).toEqual({
      ok: true,
      baseUrl: "https://[2606:4700::1111]:8443",
      hostname: "2606:4700::1111",
    });
  });

  test("rejects userinfo, query strings, and fragments", () => {
    expect(normalizeCustomProxyBaseUrl("https://user:pw@proxy.example.com")).toEqual({
      ok: false,
      reason: "credentials_not_allowed",
    });
    expect(normalizeCustomProxyBaseUrl("https://token@proxy.example.com")).toEqual({
      ok: false,
      reason: "credentials_not_allowed",
    });
    expect(normalizeCustomProxyBaseUrl("https://proxy.example.com/?key=1")).toEqual({
      ok: false,
      reason: "query_not_allowed",
    });
    expect(normalizeCustomProxyBaseUrl("https://proxy.example.com/?")).toEqual({
      ok: false,
      reason: "query_not_allowed",
    });
    expect(normalizeCustomProxyBaseUrl("https://proxy.example.com/#top")).toEqual({
      ok: false,
      reason: "query_not_allowed",
    });
  });

  test("rejects malformed input and non-http schemes", () => {
    for (const raw of ["", "proxy.example.com", "not a url", "ftp://proxy.example.com", "file:///etc/hosts"]) {
      expect(normalizeCustomProxyBaseUrl(raw)).toEqual({ ok: false, reason: "invalid_url" });
    }
  });

  test("rejects input longer than the contract maximum", () => {
    const raw = `https://proxy.example.com/${"a".repeat(CUSTOM_PROXY_BASE_URL_MAX_LENGTH)}`;
    expect(normalizeCustomProxyBaseUrl(raw)).toEqual({ ok: false, reason: "too_long" });
    const atLimit = `https://proxy.example.com/${"a".repeat(CUSTOM_PROXY_BASE_URL_MAX_LENGTH - 26)}`;
    expect(atLimit).toHaveLength(CUSTOM_PROXY_BASE_URL_MAX_LENGTH);
    expect(normalizeCustomProxyBaseUrl(atLimit)).toMatchObject({ ok: true });
  });
});

describe("customProxyCodexBaseUrl", () => {
  test("appends /v1 to the root unless it is already there", () => {
    expect(customProxyCodexBaseUrl("https://proxy.example.com")).toBe("https://proxy.example.com/v1");
    expect(customProxyCodexBaseUrl("https://proxy.example.com/gateway")).toBe("https://proxy.example.com/gateway/v1");
    expect(customProxyCodexBaseUrl("https://proxy.example.com/v1")).toBe("https://proxy.example.com/v1");
    expect(customProxyCodexBaseUrl("https://proxy.example.com/v10")).toBe("https://proxy.example.com/v10/v1");
  });
});

describe("customProxyEgressDomains", () => {
  test("returns only the proxy host", () => {
    expect(customProxyEgressDomains("https://proxy.example.com:8443/gateway")).toEqual(["proxy.example.com"]);
    expect(customProxyEgressDomains("https://[2606:4700::1111]:8443")).toEqual(["2606:4700::1111"]);
  });
});
