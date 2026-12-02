import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { fetchInProcess } from "@/__tests__/in-process-fetch.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import { createServer, type ServerDeps } from "../../server.ts";
import {
  CROSS_SITE_WRITE_REJECTED_MESSAGE,
  crossSiteCookieWriteVerdict,
  rejectCrossSiteCookieWrite,
  SESSION_ISSUING_PATHS,
  SESSION_ISSUING_REQUEST_NOT_JSON_MESSAGE,
  sessionIssuingRequestVerdict,
} from "../cross-site-write-guard.ts";

const APP_ORIGIN = "https://studio.example.test";
const PUBLISHED_SITE_ORIGIN = "https://attacker-site.studio.example.test";
const SECURE_COOKIE = "__Host-somic_session=victim-session";

function request(init: {
  method?: string;
  url?: string;
  cookie?: string | null;
  headers?: Record<string, string>;
}): Request {
  const headers = new Headers(init.headers);
  const cookie = init.cookie === undefined ? SECURE_COOKIE : init.cookie;
  if (cookie) headers.set("Cookie", cookie);
  return new Request(init.url ?? "https://studio.example.test/join/ATTACKER", {
    method: init.method ?? "POST",
    headers,
  });
}

describe("crossSiteCookieWriteVerdict", () => {
  test("rejects a cookie-authenticated POST from a published site (same-site subdomain)", () => {
    const req = request({ headers: { "Sec-Fetch-Site": "same-site", Origin: PUBLISHED_SITE_ORIGIN } });
    expect(crossSiteCookieWriteVerdict(req)).toBe("reject");
  });

  test("rejects a cookie-authenticated write from any other site, for every unsafe method", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const req = request({ method, headers: { "Sec-Fetch-Site": "cross-site", Origin: "https://evil.test" } });
      expect(crossSiteCookieWriteVerdict(req)).toBe("reject");
    }
  });

  test("rejects an opaque-origin page and a browser that names no Origin for a cross-site write", () => {
    expect(crossSiteCookieWriteVerdict(request({ headers: { "Sec-Fetch-Site": "cross-site", Origin: "null" } }))).toBe(
      "reject",
    );
    expect(crossSiteCookieWriteVerdict(request({ headers: { "Sec-Fetch-Site": "same-site" } }))).toBe("reject");
  });

  test("rejects an unknown Sec-Fetch-Site value instead of guessing", () => {
    const req = request({ headers: { "Sec-Fetch-Site": "same-party", Origin: APP_ORIGIN } });
    expect(crossSiteCookieWriteVerdict(req)).toBe("reject");
  });

  test("rejects an older browser without Sec-Fetch-Site whose Origin is not allowlisted", () => {
    expect(crossSiteCookieWriteVerdict(request({ headers: { Origin: PUBLISHED_SITE_ORIGIN } }))).toBe("reject");
  });

  test("admits the app's own same-origin write", () => {
    const req = request({ headers: { "Sec-Fetch-Site": "same-origin", Origin: APP_ORIGIN } });
    expect(crossSiteCookieWriteVerdict(req)).toBe("admit");
  });

  test("admits a user-initiated request (Sec-Fetch-Site: none)", () => {
    expect(crossSiteCookieWriteVerdict(request({ headers: { "Sec-Fetch-Site": "none" } }))).toBe("admit");
  });

  test("admits an allowlisted Studio origin on another port (local Vite UI → API)", () => {
    const req = request({ headers: { "Sec-Fetch-Site": "same-site", Origin: "http://localhost:5173" } });
    expect(crossSiteCookieWriteVerdict(req)).toBe("admit");
  });

  test("rejects a cookie-authenticated write that carries neither Sec-Fetch-Site nor Origin", () => {
    // An old browser's form POST from a same-site page looks exactly like this.
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(crossSiteCookieWriteVerdict(request({ method }))).toBe("reject");
    }
  });

  test("admits a bearer-token client from any origin — it carries no ambient cookie to borrow", () => {
    const req = request({
      cookie: null,
      headers: {
        Authorization: "Bearer desktop-token",
        "Sec-Fetch-Site": "cross-site",
        Origin: "capacitor://localhost",
      },
    });
    expect(crossSiteCookieWriteVerdict(req)).toBe("admit");
  });

  test("admits a signed webhook (server-to-server, no cookie)", () => {
    const req = request({
      url: "https://studio.example.test/billing/webhook",
      cookie: null,
      headers: { "Stripe-Signature": "t=1,v1=abc", "Content-Type": "application/json" },
    });
    expect(crossSiteCookieWriteVerdict(req)).toBe("admit");
  });

  test("admits reads, even cross-site with a cookie", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const req = request({ method, headers: { "Sec-Fetch-Site": "cross-site", Origin: "https://evil.test" } });
      expect(crossSiteCookieWriteVerdict(req)).toBe("admit");
    }
  });

  test("admits the token-gated runtime preview gateway, whose opaque-origin app posts to itself", () => {
    const req = request({
      url: "https://studio.example.test/runtime/preview/preview-token/api/items",
      headers: { "Sec-Fetch-Site": "cross-site", Origin: "null" },
    });
    expect(crossSiteCookieWriteVerdict(req)).toBe("admit");
  });

  test("the local http session cookie is guarded the same way", () => {
    const req = new Request("http://studio.localhost:3158/join/ATTACKER", {
      method: "POST",
      headers: {
        Cookie: "somic_session=victim",
        "Sec-Fetch-Site": "same-site",
        Origin: "http://evil.studio.localhost",
      },
    });
    expect(crossSiteCookieWriteVerdict(req)).toBe("reject");
  });
});

/** The spellings of `path` the router still dispatches to it. */
function slashVariants(path: string): string[] {
  return [`${path}/`, `/${path}`, `//${path}//`, `${path}///`];
}

describe("SESSION_ISSUING_PATHS", () => {
  test("names only real public POST routes, so a rename cannot silently drop one from the guard", () => {
    // buildServerRouteEntries references handlers by name; only the route table's shape matters here.
    const scope = new Proxy({}, { get: () => undefined });
    const publicPosts = new Set(
      (buildServerRouteEntries(scope as never).filter(Boolean) as RouteEntry[])
        .filter((entry) => entry.method === "POST" && entry.access === "public")
        .map((entry) => entry.path),
    );
    for (const path of SESSION_ISSUING_PATHS) expect(publicPosts.has(path)).toBe(true);
  });

  test("guards the first-run routes that sign the owner in: the setup link and the `./awesomic open` code", () => {
    expect(SESSION_ISSUING_PATHS.has("/auth/install")).toBe(true);
    expect(SESSION_ISSUING_PATHS.has("/auth/signin-code")).toBe(true);
  });
});

describe("sessionIssuingRequestVerdict (login CSRF)", () => {
  function issuing(path: string, headers: Record<string, string>, method = "POST"): Request {
    // No session cookie: login CSRF targets a visitor who is not signed in yet.
    return new Request(`https://studio.example.test${path}`, { method, headers });
  }

  test("rejects a cross-site form post to every session-issuing route, cookie or not", () => {
    for (const path of SESSION_ISSUING_PATHS) {
      const formPost = issuing(path, {
        "Content-Type": "text/plain",
        "Sec-Fetch-Site": "cross-site",
        Origin: "https://evil.test",
      });
      expect(sessionIssuingRequestVerdict(formPost)).not.toBe("admit");
    }
  });

  test("guards every spelling the router dispatches to a sign-in route (extra leading or trailing slashes)", () => {
    for (const path of SESSION_ISSUING_PATHS) {
      for (const variant of slashVariants(path)) {
        const formPost = issuing(variant, {
          "Content-Type": "text/plain",
          "Sec-Fetch-Site": "cross-site",
          Origin: "https://evil.test",
        });
        expect([variant, sessionIssuingRequestVerdict(formPost)]).toEqual([variant, "reject-cross-site"]);
      }
    }
  });

  test("refuses a non-JSON body even when the browser says same-origin", () => {
    for (const contentType of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      const req = issuing("/auth/login", { "Content-Type": contentType, "Sec-Fetch-Site": "same-origin" });
      expect(sessionIssuingRequestVerdict(req)).toBe("reject-not-json");
    }
    expect(sessionIssuingRequestVerdict(issuing("/auth/login", { "Sec-Fetch-Site": "same-origin" }))).toBe(
      "reject-not-json",
    );
  });

  test("rejects a JSON post from a published site or any page the allowlist does not name", () => {
    const sameSite = issuing("/auth/login", {
      "Content-Type": "application/json",
      "Sec-Fetch-Site": "same-site",
      Origin: PUBLISHED_SITE_ORIGIN,
    });
    expect(sessionIssuingRequestVerdict(sameSite)).toBe("reject-cross-site");
    const oldBrowser = issuing("/auth/register", { "Content-Type": "application/json", Origin: "https://evil.test" });
    expect(sessionIssuingRequestVerdict(oldBrowser)).toBe("reject-cross-site");
  });

  test("admits the app (web, desktop and iOS shells load the app origin) and the local Vite UI", () => {
    const app = issuing("/auth/login", {
      "Content-Type": "application/json",
      "Sec-Fetch-Site": "same-origin",
      Origin: APP_ORIGIN,
    });
    expect(sessionIssuingRequestVerdict(app)).toBe("admit");
    const charset = issuing("/auth/verify-email", {
      "Content-Type": "application/json; charset=utf-8",
      "Sec-Fetch-Site": "same-origin",
    });
    expect(sessionIssuingRequestVerdict(charset)).toBe("admit");
    const vite = issuing("/auth/login", {
      "Content-Type": "application/json",
      "Sec-Fetch-Site": "same-site",
      Origin: "http://localhost:5173",
    });
    expect(sessionIssuingRequestVerdict(vite)).toBe("admit");
  });

  test("admits a JSON client that is not a browser (no Sec-Fetch-Site, no Origin)", () => {
    // A browser cannot send a cross-origin JSON body without a CORS preflight the API refuses.
    const cli = issuing("/auth/login", { "Content-Type": "application/json" });
    expect(sessionIssuingRequestVerdict(cli)).toBe("admit");
  });

  test("leaves other routes and reads to the cookie guard", () => {
    expect(
      sessionIssuingRequestVerdict(issuing("/auth/password-reset/request", { "Content-Type": "text/plain" })),
    ).toBe("admit");
    expect(sessionIssuingRequestVerdict(issuing("/auth/login", {}, "GET"))).toBe("admit");
  });
});

describe("rejectCrossSiteCookieWrite", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("warn");
  });
  afterEach(() => restoreLogLevel());

  test("logs one warn line per rejection without the secret-bearing path tail", () => {
    const lines: string[] = [];
    const write = spyOn(process.stderr, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      const rejected = rejectCrossSiteCookieWrite(
        request({ headers: { "Sec-Fetch-Site": "same-site", Origin: PUBLISHED_SITE_ORIGIN } }),
      );
      const admitted = rejectCrossSiteCookieWrite(request({ headers: { "Sec-Fetch-Site": "same-origin" } }));
      expect(rejected?.status).toBe(403);
      expect(admitted).toBeNull();
    } finally {
      write.mockRestore();
    }
    const entries = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.component === "cross-site-write-guard");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      level: "warn",
      method: "POST",
      path_root: "/join",
      sec_fetch_site: "same-site",
      origin: PUBLISHED_SITE_ORIGIN,
    });
    expect(JSON.stringify(entries[0])).not.toContain("ATTACKER");
  });
});

describe("cross-site write guard at the HTTP boundary", () => {
  test("a published site cannot make the visitor join a team; the app itself still reaches the route", async () => {
    const pool = new SessionLookupPool();
    const server = createServer({
      pool: pool as unknown as ServerDeps["pool"],
      redis: {} as unknown as ServerDeps["redis"],
      eventBus: {
        emit: async () => {},
        subscribe: () => () => {},
        shutdown: async () => {},
      } as unknown as ServerDeps["eventBus"],
      eventStore: { append: async () => {}, getEvents: async () => [] } as unknown as ServerDeps["eventStore"],
      port: 0,
    });

    try {
      const crossSite = await fetchInProcess<{ code: string; message: string }>(server, "/join/ATTACKER", {
        method: "POST",
        headers: {
          Cookie: "somic_session=victim-session",
          "Content-Type": "text/plain;charset=UTF-8",
          "Sec-Fetch-Site": "same-site",
          Origin: "http://attacker-site.test",
        },
        body: "{}",
      });
      expect(crossSite.status).toBe(403);
      expect(crossSite.body.code).toBe("FORBIDDEN");
      expect(crossSite.body.message).toBe(CROSS_SITE_WRITE_REJECTED_MESSAGE);
      expect(pool.sessionLookups).toBe(0);

      const sameOrigin = await fetchInProcess(server, "/join/ATTACKER", {
        method: "POST",
        headers: {
          Cookie: "somic_session=victim-session",
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "same-origin",
        },
        body: "{}",
      });
      // The request reaches the route's session check; the fake pool knows no session.
      expect(sameOrigin.status).toBe(401);
      expect(pool.sessionLookups).toBeGreaterThan(0);
    } finally {
      server.stop();
    }
  });
});

describe("login CSRF at the HTTP boundary", () => {
  test("a cross-site text/plain form post cannot sign the visitor in; the app's JSON request still reaches the route", async () => {
    const pool = new SessionLookupPool();
    const server = createServer({
      pool: pool as unknown as ServerDeps["pool"],
      redis: {} as unknown as ServerDeps["redis"],
      eventBus: {
        emit: async () => {},
        subscribe: () => () => {},
        shutdown: async () => {},
      } as unknown as ServerDeps["eventBus"],
      eventStore: { append: async () => {}, getEvents: async () => [] } as unknown as ServerDeps["eventStore"],
      port: 0,
    });

    try {
      for (const path of [...SESSION_ISSUING_PATHS].flatMap((p) => [p, ...slashVariants(p)])) {
        const before = pool.userLookups;
        const formPost = await fetchInProcess<{ code: string; message: string }>(server, path, {
          method: "POST",
          headers: { "Content-Type": "text/plain", "Sec-Fetch-Site": "cross-site", Origin: "https://evil.test" },
          body: JSON.stringify({ email: "attacker@evil.test", password: "attacker-pass", token: "attacker-token" }),
        });
        expect(formPost.status).toBe(403);
        expect(formPost.body.message).toBe(CROSS_SITE_WRITE_REJECTED_MESSAGE);
        expect(pool.userLookups).toBe(before);
      }

      const notJson = await fetchInProcess<{ code: string; message: string }>(server, "/auth/login", {
        method: "POST",
        headers: { "Content-Type": "text/plain", "Sec-Fetch-Site": "same-origin" },
        body: JSON.stringify({ email: "a@b.test", password: "whatever-pass" }),
      });
      expect(notJson.status).toBe(415);
      expect(notJson.body.message).toBe(SESSION_ISSUING_REQUEST_NOT_JSON_MESSAGE);

      const app = await fetchInProcess(server, "/auth/verify-email", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
        body: JSON.stringify({ token: "unknown-token" }),
      });
      // The request reaches the handler; the fake pool knows no such token.
      expect(app.status).toBe(400);
      expect(pool.userLookups).toBeGreaterThan(0);

      // The router dispatches a trailing-slash spelling to the same handler, which is why the
      // guard must match it too.
      const lookupsBefore = pool.userLookups;
      const trailing = await fetchInProcess(server, "/auth/verify-email/", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
        body: JSON.stringify({ token: "unknown-token" }),
      });
      expect(trailing.status).toBe(400);
      expect(pool.userLookups).toBeGreaterThan(lookupsBefore);
    } finally {
      server.stop();
    }
  });
});

class SessionLookupPool {
  userLookups = 0;

  sessionLookups = 0;

  async query<T>(sql: string): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("FROM sessions s") && sql.includes("WHERE s.token = $1")) this.sessionLookups += 1;
    if (/\busers\b/.test(sql)) this.userLookups += 1;
    return { rows: [], rowCount: 0 };
  }
}
