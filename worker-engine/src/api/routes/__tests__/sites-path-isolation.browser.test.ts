import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "playwright-core";
import type { StorageDriver } from "@/storage/index.ts";
import { CHROMIUM_LAUNCH_TIMEOUT_MS, launchHeadlessChromium } from "@/tools/playwright-launch.ts";
import { signSiteAccessGrant, siteAccessSecret } from "../site-platform-access.ts";
import { handlePublicSite } from "../sites-helpers.ts";

/**
 * A path link serves a published site on the app's own origin. In a real
 * browser, the site's scripts must not read the app's storage (where the
 * signed-in bearer token lives) or call the app with the viewer's cookie, while
 * the site's own files, members-only ones included, still load.
 */

const APP_HOST = "studio.example.test";
const SITE_ID = "11111111-1111-4111-8111-111111111111";
const TOKEN = "studio-bearer-token-fake-0001";

const SITE_PAGE = `<!doctype html><link rel="stylesheet" href="a.css"><body><script>
const results = [];
try { results.push("storage=" + localStorage.getItem("somic_auth_token")); } catch (error) { results.push("storage=blocked"); }
results.push("origin=" + self.origin);
fetch("/api/me", { credentials: "include" })
  .then((r) => r.text(), () => "failed")
  .then((text) => { results.push("api=" + text); document.title = results.join(" "); });
</script></body>`;

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let platformAccess: "public" | "project" = "public";
const previousEnv = { appUrl: process.env.PUBLIC_APP_URL, secret: process.env.SOMIC_SECRET_ENC_KEY };

const files: Record<string, { body: string; type: string }> = {
  "/": { body: SITE_PAGE, type: "text/html; charset=utf-8" },
  "/a.css": { body: "body { color: rgb(1, 2, 3); }", type: "text/css" },
};

const pool = {
  query: async (_sql: string, params: unknown[] = []) => {
    const candidates = params[1] as string[];
    const matched = candidates.find((path) => path in files);
    const file = matched ? files[matched] : undefined;
    return {
      rows: [
        {
          storage_path: matched ? `store${matched}` : null,
          content_type: file?.type ?? null,
          size_bytes: file ? String(Buffer.byteLength(file.body)) : null,
          matched_path: matched ?? null,
          domain_kind: "free_subdomain",
          site_id: SITE_ID,
          platform_access: platformAccess,
          search_indexing: false,
          publish_id: "publish-1",
          site_config: null,
          cache_control: "no-cache",
        },
      ],
    };
  },
};
const storage = {
  getStream: async (key: string) => new Response(files[key.slice("store".length)]?.body ?? "").body,
} as unknown as StorageDriver;

/** A throwaway self-signed certificate: members-only access rides a `Secure; SameSite=None` cookie. */
async function selfSignedCertificate(): Promise<{ cert: string; key: string }> {
  const dir = await mkdtemp(join(tmpdir(), "site-path-tls-"));
  try {
    const run = Bun.spawnSync(
      ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${APP_HOST}`].concat([
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
      ]),
      { stdout: "ignore", stderr: "pipe", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
    );
    if (run.exitCode !== 0) throw new Error(`openssl failed: ${run.stderr.toString()}`);
    return { cert: await readFile(join(dir, "cert.pem"), "utf8"), key: await readFile(join(dir, "key.pem"), "utf8") };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: await selfSignedCertificate(),
    async fetch(raw) {
      const url = new URL(raw.url);
      // Stand-ins for the app: its page keeps the bearer token in storage, its API trusts the session cookie.
      if (url.pathname === "/app") {
        return new Response(`<script>localStorage.setItem("somic_auth_token", ${JSON.stringify(TOKEN)})</script>`, {
          headers: { "Content-Type": "text/html", "Set-Cookie": "session=signed-in; Path=/; SameSite=Lax" },
        });
      }
      if (url.pathname === "/api/me") {
        const signedIn = raw.headers.get("cookie")?.includes("session=signed-in");
        return new Response(signedIn ? "viewer-session" : "anonymous", {
          headers: {
            "Access-Control-Allow-Origin": raw.headers.get("origin") ?? "*",
            "Access-Control-Allow-Credentials": "true",
          },
        });
      }
      return (await handlePublicSite(pool as never, raw, storage)) ?? new Response("not a site", { status: 404 });
    },
  });
  browser = await launchHeadlessChromium({ args: [`--host-resolver-rules=MAP ${APP_HOST} 127.0.0.1`] });
}, CHROMIUM_LAUNCH_TIMEOUT_MS);

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

beforeEach(() => {
  process.env.PUBLIC_APP_URL = `https://${APP_HOST}:${server.port}`;
  process.env.SOMIC_SECRET_ENC_KEY = "7".repeat(64);
});

afterEach(() => {
  platformAccess = "public";
  if (previousEnv.appUrl === undefined) delete process.env.PUBLIC_APP_URL;
  else process.env.PUBLIC_APP_URL = previousEnv.appUrl;
  if (previousEnv.secret === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
  else process.env.SOMIC_SECRET_ENC_KEY = previousEnv.secret;
});

async function openAsSignedInViewer(path: string) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const origin = `https://${APP_HOST}:${server.port}`;
  await page.goto(`${origin}/app`);
  await page.goto(`${origin}${path}`);
  await page.waitForFunction(() => document.title.includes("api="));
  const color = await page.evaluate(() => getComputedStyle(document.body).color);
  return { context, page, title: await page.title(), color };
}

describe("path-link isolation in a real browser", () => {
  test("a public site's scripts cannot read the app's storage or call it as the viewer", async () => {
    const { context, title, color } = await openAsSignedInViewer("/s/launch/");
    expect(title).toContain("storage=blocked");
    expect(title).toContain("origin=null");
    expect(title).not.toContain(TOKEN);
    expect(title).toContain("api=anonymous");
    expect(color).toBe("rgb(1, 2, 3)");
    await context.close();
  }, 30_000);

  test("a members-only site loads its own files with the viewer's access, still isolated", async () => {
    platformAccess = "project";
    const grant = signSiteAccessGrant(siteAccessSecret(), {
      siteId: SITE_ID,
      host: APP_HOST,
      userId: "user-1",
      exp: Date.now() + 60_000,
    });
    const { context, page, title, color } = await openAsSignedInViewer(
      `/s/launch/__studio_access?return=%2F&t=${encodeURIComponent(grant)}`,
    );
    expect(new URL(page.url()).pathname).toMatch(/^\/s\/launch\/~[A-Za-z0-9_-]{32}\/$/);
    expect(title).toContain("storage=blocked");
    expect(title).not.toContain(TOKEN);
    expect(title).toContain("api=anonymous");
    expect(color).toBe("rgb(1, 2, 3)");
    await context.close();
  }, 30_000);
});
