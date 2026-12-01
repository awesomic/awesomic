/**
 * Links routes — pure helper tests (URL validation + OG parse).
 *
 * Rate-limit logic tested via an ioredis mock. Full HTTP + real DB + live
 * OG fetch lands with T1.A.7 server integration.
 */

import { describe, expect, test } from "bun:test";
import { checkOgRateLimit, isReservedIp, parseAndValidateUrl, parseOg } from "../links.ts";

describe("parseAndValidateUrl", () => {
  test("accepts https URLs", () => {
    expect(parseAndValidateUrl("https://pinterest.com/pin/123").toString()).toContain("pinterest.com");
  });
  test("accepts http (degraded but allowed — e.g. internal moodboard staging)", () => {
    expect(parseAndValidateUrl("http://example.com").toString()).toContain("example.com");
  });
  test("rejects non-strings", () => {
    expect(() => parseAndValidateUrl(123)).toThrow(/string/);
    expect(() => parseAndValidateUrl(null)).toThrow(/string/);
  });
  test("rejects malformed URLs", () => {
    expect(() => parseAndValidateUrl("not a url")).toThrow(/valid/);
  });
  test("rejects non-http(s) protocols", () => {
    expect(() => parseAndValidateUrl("file:///etc/passwd")).toThrow(/protocol/);
    expect(() => parseAndValidateUrl("javascript:alert(1)")).toThrow(/protocol/);
    expect(() => parseAndValidateUrl("ftp://example.com")).toThrow(/protocol/);
  });
  test("rejects localhost + loopback (SSRF defence)", () => {
    expect(() => parseAndValidateUrl("http://localhost")).toThrow(/not permitted/);
    expect(() => parseAndValidateUrl("http://127.0.0.1")).toThrow(/not permitted/);
    expect(() => parseAndValidateUrl("http://0.0.0.0")).toThrow(/not permitted/);
  });
  test("rejects RFC 1918 private ranges", () => {
    expect(() => parseAndValidateUrl("http://10.0.0.1")).toThrow(/not permitted/);
    expect(() => parseAndValidateUrl("http://192.168.1.1")).toThrow(/not permitted/);
    expect(() => parseAndValidateUrl("http://172.16.0.1")).toThrow(/not permitted/);
    expect(() => parseAndValidateUrl("http://169.254.169.254")).toThrow(/not permitted/); // AWS metadata
  });
  test("rejects IPv6 reserved literals", () => {
    expect(() => parseAndValidateUrl("http://[::1]")).toThrow(/not permitted/);
    expect(() => parseAndValidateUrl("http://[fe80::1]")).toThrow(/not permitted/);
    expect(() => parseAndValidateUrl("http://[fc00::1]")).toThrow(/not permitted/);
    expect(() => parseAndValidateUrl("http://[fd12:3456::1]")).toThrow(/not permitted/);
  });
  test("rejects IPv4-mapped IPv6 loopback/private", () => {
    expect(() => parseAndValidateUrl("http://[::ffff:127.0.0.1]")).toThrow(/not permitted/);
    expect(() => parseAndValidateUrl("http://[::ffff:169.254.169.254]")).toThrow(/not permitted/);
  });
  test("rejects CGNAT + multicast", () => {
    expect(() => parseAndValidateUrl("http://100.64.0.1")).toThrow(/not permitted/);
    expect(() => parseAndValidateUrl("http://224.0.0.1")).toThrow(/not permitted/);
  });
});

describe("isReservedIp", () => {
  test("flags IPv4 reserved ranges", () => {
    expect(isReservedIp("127.0.0.1")).toBe(true);
    expect(isReservedIp("10.0.0.1")).toBe(true);
    expect(isReservedIp("172.20.0.1")).toBe(true);
    expect(isReservedIp("192.168.0.1")).toBe(true);
    expect(isReservedIp("169.254.169.254")).toBe(true);
    expect(isReservedIp("100.64.0.1")).toBe(true);
    expect(isReservedIp("0.0.0.0")).toBe(true);
    expect(isReservedIp("224.0.0.1")).toBe(true);
  });
  test("allows public IPv4", () => {
    expect(isReservedIp("8.8.8.8")).toBe(false);
    expect(isReservedIp("1.1.1.1")).toBe(false);
    expect(isReservedIp("172.32.0.1")).toBe(false); // just above 172.16/12
    expect(isReservedIp("100.128.0.1")).toBe(false); // just above CGNAT
  });
  test("flags IPv6 reserved", () => {
    expect(isReservedIp("::1")).toBe(true);
    expect(isReservedIp("fe80::1")).toBe(true);
    expect(isReservedIp("fc00::1")).toBe(true);
    expect(isReservedIp("ff02::1")).toBe(true);
  });
  test("treats non-IP strings as reserved", () => {
    expect(isReservedIp("not-an-ip")).toBe(true);
  });
});

describe("parseOg", () => {
  const base = new URL("https://example.com/page");

  test("picks og:title + og:description + og:image", () => {
    const html = `<html><head>
      <meta property="og:title" content="Awesome Page">
      <meta property="og:description" content="The best page">
      <meta property="og:image" content="/hero.png">
    </head></html>`;
    const og = parseOg(html, base);
    expect(og.title).toBe("Awesome Page");
    expect(og.description).toBe("The best page");
    expect(og.image).toBe("https://example.com/hero.png");
    expect(og.domain).toBe("example.com");
  });

  test("falls back to twitter:* + <title>", () => {
    const html = `<html><head>
      <title>Fallback Title</title>
      <meta name="twitter:description" content="tw desc">
      <meta name="description" content="should not win — twitter did">
    </head></html>`;
    const og = parseOg(html, base);
    expect(og.title).toBe("Fallback Title");
    expect(og.description).toBe("tw desc");
  });

  test("decodes HTML entities", () => {
    const html = `<meta property="og:title" content="Tom &amp; Jerry &quot;Live&quot;">`;
    const og = parseOg(html, base);
    expect(og.title).toBe('Tom & Jerry "Live"');
  });

  test("resolves favicon with fallback to /favicon.ico", () => {
    const bare = parseOg("<html></html>", base);
    expect(bare.favicon).toBe("https://example.com/favicon.ico");
    const html = `<link rel="icon" href="/custom.ico">`;
    const custom = parseOg(html, base);
    expect(custom.favicon).toBe("https://example.com/custom.ico");
  });

  test("clips very long titles + descriptions", () => {
    const long = "x".repeat(1000);
    const html = `<meta property="og:title" content="${long}"><meta property="og:description" content="${long}">`;
    const og = parseOg(html, base);
    expect(og.title?.length).toBeLessThanOrEqual(300);
    expect(og.description?.length).toBeLessThanOrEqual(600);
  });

  test("extracts lightweight brand identity primitives", () => {
    const html = `<html><head>
      <meta name="theme-color" content="#0f172a">
      <link rel="apple-touch-icon" href="/apple-touch.png">
      <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;700">
      <style>
        :root { --brand: #2383E2; --font-display: "Inter Display", sans-serif; }
        body { color: rgb(15, 23, 42); font-family: "Inter", system-ui, sans-serif; }
      </style>
      <script type="application/ld+json">{"@type":"Organization","logo":"/logo.svg"}</script>
      <img alt="Partner logo" src="/openai-logo.svg">
    </head></html>`;

    const og = parseOg(html, base);
    expect(og.brand_identity?.theme_color).toBe("#0f172a");
    // Brand palette is no longer extracted in the sync HTTP path — see
    // lib/url-import/llm-design-md.ts for the canonical extractor.
    expect(og.brand_identity).not.toHaveProperty("colors");
    expect(og.brand_identity?.typography).toContain("Inter");
    expect(og.brand_identity?.typography).toContain("Inter Display");
    expect(og.brand_identity?.logo).toBe("https://example.com/logo.svg");
    expect(og.brand_identity?.icons).toContain("https://example.com/apple-touch.png");
  });

  test("does not treat arbitrary body logo images as the source brand logo", () => {
    const html = `<html><body>
      <img alt="OpenAI logo" src="/openai-logo.svg">
      <img alt="Customer logo" src="/customer-logo.svg">
    </body></html>`;

    const og = parseOg(html, base);
    expect(og.brand_identity?.logo).toBeUndefined();
  });
});

describe("checkOgRateLimit", () => {
  function makeRedis() {
    const store = new Map<string, number>();
    return {
      incr: async (k: string) => {
        const v = (store.get(k) ?? 0) + 1;
        store.set(k, v);
        return v;
      },
      expire: async () => 1,
      __store: store,
      // biome-ignore lint/suspicious/noExplicitAny: mock typing
    } as any;
  }

  test("first 10 calls allowed, 11th denied", async () => {
    const redis = makeRedis();
    for (let i = 0; i < 10; i++) expect(await checkOgRateLimit(redis, "p1")).toBe(true);
    expect(await checkOgRateLimit(redis, "p1")).toBe(false);
  });

  function makeTtlRedis(initialTtl = -1) {
    const store = new Map<string, number>();
    let ttl = initialTtl;
    return {
      incr: async (k: string) => {
        const v = (store.get(k) ?? 0) + 1;
        store.set(k, v);
        return v;
      },
      expire: async (_k: string, seconds: number, mode?: string) => {
        if (mode !== "NX" || ttl < 0) ttl = seconds;
        return 1;
      },
      get __ttl() {
        return ttl;
      },
      // biome-ignore lint/suspicious/noExplicitAny: mock typing
    } as any;
  }

  test("repairs an OG window that lost its expiry", async () => {
    const redis = makeTtlRedis();
    await checkOgRateLimit(redis, "p3");
    expect(redis.__ttl).toBe(60);
  });

  test("does not extend an OG window that still has an expiry", async () => {
    const redis = makeTtlRedis(17);
    await checkOgRateLimit(redis, "p4");
    await checkOgRateLimit(redis, "p4");
    expect(redis.__ttl).toBe(17);
  });

  test("fails open when Redis throws instead of 500-ing the request", async () => {
    // The sibling IP limiter (api/middleware/rate-limit.ts) allows the request
    // on a Redis error. Before this guard the OG limiter let the rejection
    // reach withErrorHandler, which turned a Redis blip into a 500.
    const redis = {
      incr: async () => {
        throw new Error("injected redis outage");
      },
      expire: async () => 1,
      // biome-ignore lint/suspicious/noExplicitAny: mock typing
    } as any;

    expect(await checkOgRateLimit(redis, "p5")).toBe(true);
  });

  test("counts are per-project", async () => {
    const redis = makeRedis();
    for (let i = 0; i < 10; i++) await checkOgRateLimit(redis, "p1");
    // p2 still fresh
    expect(await checkOgRateLimit(redis, "p2")).toBe(true);
  });
});
