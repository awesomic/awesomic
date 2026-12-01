/**
 * Real-Chromium proof that the browse broker's per-call browser can use its
 * confined context's egress proxy. `handleBrowseProxy` launches Chromium with
 * the production `--host-resolver-rules`; the confined context then sends every
 * request to a loopback proxy. If those rules also map the proxy's own address
 * to NOTFOUND, every navigation fails with `net::ERR_PROXY_CONNECTION_FAILED`
 * and the agent cannot read any website.
 *
 * A loopback page under an allowed artifact prefix stands in for the public
 * site, so the request still travels through the egress proxy without network
 * access. A second loopback server stands in for an internal service.
 *
 * Opt-in like the sibling egress e2e files: other tests replace `playwright-core`
 * with `mock.module`, which is process-wide in bun.
 * Run: RUN_E2E=1 bun test src/sandbox/__tests__/browse-proxy.e2e.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Browser } from "playwright-core";
import type { BrowseToolResult } from "../../tools/browser/browse-core.ts";
import { gotoGuarded, openConfinedContext } from "../../tools/browser/egress-guard.ts";
import { SsrfGuardRejectionError } from "../../tools/browser-utils.ts";
import { handleBrowseProxy } from "../proxy/browse.ts";
import type { ProxyRateLimiter } from "../proxy/rate-limit.ts";
import { issueSandboxToken, SANDBOX_TOKEN_AUDIENCE_BROWSER } from "../proxy/tokens.ts";

const RUN_E2E = process.env.RUN_E2E === "1";
const SITE_PATH = "/site/";
const allowAll: ProxyRateLimiter = { check: () => ({ allowed: true, retryAfterMs: 0 }) } as ProxyRateLimiter;

let site: ReturnType<typeof Bun.serve>;
let internal: ReturnType<typeof Bun.serve>;
const internalHits: string[] = [];

function html(body: string): Response {
  return new Response(`<!doctype html><html><body>${body}</body></html>`, {
    headers: { "content-type": "text/html" },
  });
}

beforeAll(() => {
  if (!RUN_E2E) return;
  internal = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      internalHits.push(new URL(req.url).pathname);
      return html("<h1>INTERNAL SECRET</h1>");
    },
  });
  site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === `${SITE_PATH}page.html`) return html("<h1>Public page</h1>");
      if (path === `${SITE_PATH}to-internal`) return Response.redirect(`http://127.0.0.1:${internal.port}/secret`, 302);
      if (path === `${SITE_PATH}to-metadata`) return Response.redirect("http://169.254.169.254/latest/meta-data/", 302);
      return new Response("not found", { status: 404 });
    },
  });
});

afterAll(() => {
  if (!RUN_E2E) return;
  site?.stop(true);
  internal?.stop(true);
});

beforeEach(() => {
  internalHits.length = 0;
});

function sitePrefix(): string {
  return `http://127.0.0.1:${site.port}${SITE_PATH}`;
}

/** Stand-in for `runBrowseUrl`'s page load: same confined context, a loopback site instead of the internet. */
function readThroughConfinedContext(path: string) {
  return async (_input: unknown, browser: Browser): Promise<BrowseToolResult> => {
    const { context, guard } = await openConfinedContext(browser, {}, { allowedInternalPrefixes: [sitePrefix()] });
    try {
      const page = await context.newPage();
      await gotoGuarded(page, `${sitePrefix()}${path}`, { waitUntil: "load", timeout: 15_000 }, guard);
      await guard.assertClean();
      return { content: [{ type: "text", text: await page.innerText("body") }] };
    } catch (error) {
      const blocked = error instanceof SsrfGuardRejectionError;
      return { content: [{ type: "text", text: JSON.stringify({ blocked, error: String(error) }) }], isError: true };
    } finally {
      await context.close();
    }
  };
}

async function browse(path: string): Promise<BrowseToolResult> {
  const token = issueSandboxToken("sbx-browse-e2e", "session-browse-e2e", SANDBOX_TOKEN_AUDIENCE_BROWSER);
  const res = await handleBrowseProxy(
    new Request("https://worker.example.com/proxy/browse", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ url: "https://public.example/" }),
    }),
    {
      // Production launch (real Chromium, real resolver rules); only DNS for the
      // requested host and the page load itself are replaced.
      resolveHost: async () => ["93.184.216.34"],
      rateLimiter: allowAll,
      runBrowseUrl: readThroughConfinedContext(path),
    },
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: BrowseToolResult }).result;
}

function text(result: BrowseToolResult): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

describe.skipIf(!RUN_E2E)("browse broker Chromium (real browser)", () => {
  test("loads a page through the confined context's egress proxy", async () => {
    const result = await browse("page.html");
    expect(text(result)).not.toContain("ERR_PROXY_CONNECTION_FAILED");
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("Public page");
  }, 60_000);

  test("a redirect to an internal service is blocked and never requested", async () => {
    const result = await browse("to-internal");
    expect(result.isError).toBe(true);
    expect(JSON.parse(text(result)).blocked).toBe(true);
    expect(text(result)).not.toContain("INTERNAL SECRET");
    expect(internalHits).toEqual([]);
  }, 60_000);

  test("a redirect to cloud metadata is blocked as an SSRF attempt", async () => {
    const result = await browse("to-metadata");
    expect(result.isError).toBe(true);
    expect(JSON.parse(text(result)).blocked).toBe(true);
  }, 60_000);
});
