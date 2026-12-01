import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import type { ConnectableApp } from "@/apps/app-auth-config.ts";
import { createAppCatalogStore } from "@/apps/app-catalog-store.ts";
import { createConnectStateStore } from "@/apps/app-connect-state.ts";
import { createAppConnectionsStore } from "@/apps/app-connections-store.ts";
import { createAppInterestStore } from "@/apps/app-interest-store.ts";
import { createComposioClient } from "@/apps/composio-client.ts";
import { createComposioDetailCache } from "@/apps/composio-detail-cache.ts";
import { type FakeComposio, startFakeComposio } from "@/apps/testing/fake-composio.ts";
import type { PgPool } from "@/db/pool.ts";
import { wrapAppsRoutes } from "../../apps-composition.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { createRouteDispatcher } from "../../route-registry.ts";
import { buildAppsRouteEntries } from "../../server-route-apps-entries.ts";
import { createAdminAppsHealthHandler } from "../admin-apps-health.ts";
import { createAppsActivityHandler } from "../apps-activity.ts";
import { createAppsCatalogDetailHandler } from "../apps-catalog-detail.ts";
import { createAppsComposioWebhookHandler } from "../apps-composio-webhook.ts";
import { createAppsConnectionsHandlers } from "../apps-connections.ts";
import { createAppsInterestHandlers } from "../apps-interest.ts";
import { createAppsScopesHandlers } from "../apps-scopes.ts";
import { createConnectedHandler } from "../connected.ts";

/**
 * The apps routes, mounted through their real route entries and wrappers,
 * talking to a fake Composio; plus a tiny browser with a cookie jar that follows
 * the connect chain the way a person's browser would.
 */

export const APP_ORIGIN = "http://localhost:5173";
export const WEBHOOK_SECRET = "test-composio-webhook-secret";

export interface TestUser {
  id: string;
  email: string;
  token: string;
}

export async function createUser(pool: PgPool, prefix = "roman"): Promise<TestUser> {
  const id = randomUUID();
  const email = `${prefix}-${id.slice(0, 8)}@example.test`;
  const token = `apps-test-${randomUUID()}`;
  await pool.query("INSERT INTO users (id, email, password_hash, name) VALUES ($1, $2, 'hash', 'Apps Tester')", [
    id,
    email,
  ]);
  await pool.query("INSERT INTO sessions (id, user_id, token) VALUES ($1, $2, $3)", [randomUUID(), id, token]);
  return { id, email, token };
}

/**
 * Production and the compose stack run Redis 7; `EXPIRE … NX` (used by the
 * shared fixed-window counter) does not exist before it. On an older local
 * Redis, emulate exactly that call so the routes run unchanged.
 */
export async function redisForRoutes(redis: Redis): Promise<Redis> {
  const version = Number((await redis.info("server")).match(/redis_version:(\d+)/)?.[1] ?? "7");
  if (version >= 7) return redis;
  return new Proxy(redis, {
    get(target, prop, receiver) {
      if (prop !== "expire") return Reflect.get(target, prop, receiver);
      return async (key: string, seconds: number, mode?: string) =>
        mode === "NX"
          ? (await target.ttl(key)) === -1
            ? target.expire(key, seconds)
            : 0
          : target.expire(key, seconds);
    },
  });
}

/**
 * `extraApps` are injected in front of the real catalog lookup (overlay, then
 * `app_catalog`), for tests about one connect path rather than the catalog.
 */
export function startAppsHarness(
  pool: PgPool,
  redis: Redis,
  extraApps: ConnectableApp[] = [],
  opts: { connectOrigin?: string } = {},
) {
  const fake: FakeComposio = startFakeComposio({ apiKey: "fake-composio-key" });
  const client = createComposioClient({ apiKey: "fake-composio-key", baseUrl: fake.url });
  const store = createAppConnectionsStore(pool);
  const catalog = createAppCatalogStore(pool);
  const handlers = createAppsConnectionsHandlers({
    pool,
    redis,
    client,
    store,
    state: createConnectStateStore(redis),
    findApp: async (toolkit) => extraApps.find((app) => app.toolkit === toolkit) ?? catalog.findForConnect(toolkit),
    connectOrigin: opts.connectOrigin ?? null,
    publicAppUrl: APP_ORIGIN,
  });
  const appsRoutes = wrapAppsRoutes(pool, {
    handlers,
    interest: createAppsInterestHandlers({ enabled: true, redis, interest: createAppInterestStore(pool) }),
    catalog: { enabled: true, connectOrigin: opts.connectOrigin ?? null, publicAppUrl: APP_ORIGIN, catalog },
    catalogDetail: createAppsCatalogDetailHandler({ pool, client, cache: createComposioDetailCache() }),
    scopes: createAppsScopesHandlers({ pool }),
    activity: createAppsActivityHandler(pool),
    connected: createConnectedHandler(pool),
    composioWebhook: createAppsComposioWebhookHandler({ redis, store, secret: WEBHOOK_SECRET }),
    adminHealth: createAdminAppsHealthHandler({ redis, configured: true, marginPercent: 100 }),
  });
  const dispatcher = createRouteDispatcher<AuthContext>({
    entries: buildAppsRouteEntries({ appsRoutes }),
    hasAuthCredential: () => true,
    requireAuth: false,
    unauthorizedResponse: () => new Response(null, { status: 401 }),
  });

  /** What Caddy does: strip `/api` and hand the rest to the worker. */
  async function worker(url: string, init: RequestInit = {}): Promise<Response> {
    const parsed = new URL(url);
    if (!parsed.pathname.startsWith("/api/")) throw new Error(`not a worker URL: ${url}`);
    const response = await dispatcher.handle(
      new Request(`${parsed.origin}${parsed.pathname.slice(4)}${parsed.search}`, init),
    );
    if (!response) throw new Error(`no route for ${init.method ?? "GET"} ${url}`);
    return response;
  }

  /** Signed-in API call from the app (bearer token, app origin). */
  function api(user: TestUser, path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
    return worker(`${APP_ORIGIN}/api${path}`, {
      method: init.method ?? "GET",
      headers: { Authorization: `Bearer ${user.token}`, Origin: APP_ORIGIN, "Content-Type": "application/json" },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  }

  async function startConnect(user: TestUser, toolkits: string[], returnTo = "/apps") {
    const response = await api(user, "/apps/connections/start", {
      method: "POST",
      body: { toolkits, return_to: returnTo },
    });
    return { response, body: (await response.json()) as Record<string, unknown> };
  }

  return { fake, client, store, catalog, worker, api, startConnect, stop: () => fake.stop() };
}

export type AppsHarness = ReturnType<typeof startAppsHarness>;

/** A browser: a cookie jar (the connect cookie, optionally a Studio session) and manual redirects. */
export class TestBrowser {
  private cookies = new Map<string, string>();
  lastPage = "";

  constructor(
    private readonly harness: AppsHarness,
    sessionToken?: string,
    /** `__Host-somic_session` for a browser on an https origin. */
    sessionCookie = "somic_session",
  ) {
    if (sessionToken) this.cookies.set(sessionCookie, sessionToken);
  }

  private cookieHeader(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  private remember(response: Response): void {
    for (const header of response.headers.getSetCookie()) {
      const [pair, ...attributes] = header.split(";");
      const [name, ...value] = (pair ?? "").split("=");
      if (!name) continue;
      if (attributes.some((a) => a.trim() === "Max-Age=0")) this.cookies.delete(name.trim());
      else this.cookies.set(name.trim(), value.join("="));
    }
  }

  hasConnectCookie(): boolean {
    return this.cookies.has("apps_connect");
  }

  /** The Studio session ends in this browser; the connect cookie stays. */
  signOut(): void {
    this.cookies.delete("somic_session");
    this.cookies.delete("__Host-somic_session");
  }

  /** One request, no redirect following. Fake-Composio URLs go to the fake; ours go to the worker. */
  async open(url: string, init: RequestInit = {}): Promise<Response> {
    const isComposio = url.startsWith(this.harness.fake.url);
    const headers = new Headers(init.headers);
    if (!isComposio && this.cookies.size > 0) headers.set("Cookie", this.cookieHeader());
    const response = isComposio
      ? await fetch(url, { ...init, headers, redirect: "manual" })
      : await this.harness.worker(url, { ...init, headers });
    if (!isComposio) this.remember(response);
    this.lastPage = response.headers.get("content-type")?.includes("text/html") ? await response.clone().text() : "";
    return response;
  }

  /** Open the handoff, then press Continue; returns the Composio link we were sent to. */
  async openHandoffAndContinue(firstUrl: string): Promise<string> {
    const page = await this.open(firstUrl);
    if (page.status !== 200) throw new Error(`handoff page answered ${page.status}`);
    const next = await this.open(`${new URL(firstUrl).origin}/api/apps/connections/go?go=1`);
    return locationOf(next);
  }

  /** Type a handed-off chain's confirmation code on our page, as a same-origin form post. */
  enterCode(origin: string, code: string, init: { site?: string } = {}): Promise<Response> {
    return this.open(`${origin}/api/apps/connections/go`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": init.site ?? "same-origin" },
      body: new URLSearchParams({ code }).toString(),
    });
  }

  /** On a Composio hosted page: Allow (optionally typing a key) or Cancel; then follow into our callback. */
  async decide(composioLink: string, action: "allow" | "cancel", apiKey?: string): Promise<Response> {
    const form = new URLSearchParams({ action });
    if (apiKey !== undefined) form.set("api_key", apiKey);
    const hosted = await this.open(composioLink, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    if (hosted.status !== 302) return hosted;
    return this.open(locationOf(hosted));
  }
}

export function locationOf(response: Response): string {
  const location = response.headers.get("location");
  if (response.status !== 302 || !location) throw new Error(`expected a redirect, got ${response.status}`);
  return location;
}

export function accountIdOfLink(harness: AppsHarness, composioLink: string): string {
  const token = new URL(composioLink).pathname.split("/").pop() ?? "";
  const id = harness.fake.state.links.get(token);
  if (!id) throw new Error("unknown fake link");
  return id;
}
