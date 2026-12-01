import { describe, expect, test } from "bun:test";
import { instanceDefaults } from "../instance-defaults.ts";
import {
  isHeaderSafeValue,
  runtimeOwnedHostsFromEnv,
  validateSealedHeader,
  validateSealedHost,
} from "../keychain-sealed.ts";

describe("sealed host policy", () => {
  test.each([
    ["api.stripe.com", "api.stripe.com"],
    [" API.Stripe.COM ", "api.stripe.com"],
    ["httpbin.org", "httpbin.org"],
    ["openai.com", "openai.com"],
  ])("%p is accepted as %p", (raw, host) => {
    expect(validateSealedHost(raw)).toEqual({ ok: true, host });
  });

  test.each([
    "https://api.stripe.com",
    "api.stripe.com/v1",
    "api.stripe.com:443",
    "*.stripe.com",
    "1.2.3.4",
    "169.254.169.254",
    "[::1]",
    "::1",
    "localhost",
    "api.localhost",
    "printer.local",
    "db.internal",
    "stripe",
    "api2.cursor.sh",
    "chatgpt.com",
    "api.anthropic.com",
    "API.Anthropic.com",
    "api.openai.com",
    "eu.api.openai.com",
    "github.com",
    "api.github.com",
    "raw.githubusercontent.com",
    "githubusercontent.com",
    "",
    "-bad.example.com",
    null,
    42,
  ])("%p is rejected", (raw) => {
    expect(validateSealedHost(raw)).toEqual({ ok: false });
  });

  test("this operator's own hosts and the Awesomic it connects to are rejected, subdomains included", () => {
    const own = [...instanceDefaults.blockedCustomHosts];
    if (instanceDefaults.awesomicUrl) own.push(new URL(instanceDefaults.awesomicUrl).hostname);
    for (const host of own) {
      expect(validateSealedHost(host), host).toEqual({ ok: false });
      expect(validateSealedHost(`api.${host}`), host).toEqual({ ok: false });
    }
  });

  test("the deployment's own runtime and broker hosts are rejected, subdomains included", () => {
    const runtimeHosts = runtimeOwnedHostsFromEnv({
      PUBLIC_APP_URL: "https://studio.example.dev",
      SANDBOX_PROXY_PUBLIC_BASE_URL: "https://broker.example.net/proxy",
      UI_BASE_URL: "not a url",
    });
    expect(runtimeHosts).toEqual(["studio.example.dev", "broker.example.net"]);
    expect(validateSealedHost("broker.example.net", runtimeHosts)).toEqual({ ok: false });
    expect(validateSealedHost("a.studio.example.dev", runtimeHosts)).toEqual({ ok: false });
    expect(validateSealedHost("api.example.net", runtimeHosts)).toEqual({ ok: true, host: "api.example.net" });
  });

  test("a provider host is refused once the runtime's provider base URLs point at it", () => {
    const runtimeHosts = runtimeOwnedHostsFromEnv({
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      OPENAI_BASE_URL: "https://llm-gateway.example.org/v1",
      OPENROUTER_BASE_URL: "https://router.example.org/api/v1",
      RUNTIME_CONTROL_PLANE_URL: "https://control.example.org",
    });
    expect(runtimeHosts).toEqual([
      "control.example.org",
      "api.anthropic.com",
      "llm-gateway.example.org",
      "router.example.org",
    ]);
    for (const host of runtimeHosts) expect(validateSealedHost(host, runtimeHosts)).toEqual({ ok: false });
  });

  test("the model provider hosts are refused even when no provider base URL is configured", () => {
    // Thin Claude subscription turns call api.anthropic.com straight from the shared project VM.
    expect(runtimeOwnedHostsFromEnv({})).toEqual([]);
    expect(validateSealedHost("api.anthropic.com", [])).toEqual({ ok: false });
    expect(validateSealedHost("api.openai.com", [])).toEqual({ ok: false });
  });
});

describe("sealed header policy", () => {
  test.each([
    ["authorization", "authorization"],
    ["Authorization", "authorization"],
    ["x-api-key", "x-api-key"],
    ["X-Api-Key", "x-api-key"],
  ])("%p is accepted as %p", (raw, header) => {
    expect(validateSealedHeader(raw)).toEqual({ ok: true, header });
  });

  test.each([
    "Host",
    "Cookie",
    "Set-Cookie",
    "Proxy-Authorization",
    "Content-Length",
    "Transfer-Encoding",
    "x api key",
    "x-api-key:",
    ":authority",
    "",
    "x".repeat(65),
    undefined,
  ])("%p is rejected", (raw) => {
    expect(validateSealedHeader(raw)).toEqual({ ok: false });
  });

  test("a sealed value may not carry control characters", () => {
    expect(isHeaderSafeValue("sk_test_fake_value_only")).toBe(true);
    expect(isHeaderSafeValue("fake\r\nX-Injected: 1")).toBe(false);
    expect(isHeaderSafeValue("fake\tvalue")).toBe(false);
  });
});
