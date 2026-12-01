import { describe, expect, test } from "bun:test";
import {
  blockedHostOf,
  cdpCookieParam,
  cookieInSite,
  exportLocalStorage,
  fromCdpCookie,
  hostBlockedByRules,
  isSharedCookie,
  isShowableTabUrl,
  originInSite,
  ownCookies,
  sharedCookieTags,
  startCookies,
  VisitedOrigins,
} from "../state.ts";
import type { HostCookie } from "../wire.ts";

function cookie(name: string, value: string, domain = ".example.com", extra: Partial<HostCookie> = {}): HostCookie {
  return { name, value, domain, path: "/", httpOnly: true, secure: true, ...extra };
}

describe("start cookies", () => {
  test("the person's own session goes first and another member's shared login wins on its site", () => {
    const { cookies, shared } = startCookies(
      [{ site: "example.com", cookies: [cookie("sid", "shared-value"), cookie("pref", "dark")], shared: true }],
      [cookie("sid", "own-value"), cookie("theme", "light")],
    );
    expect(cookies.map((c) => `${c.name}=${c.value}`)).toEqual(["theme=light", "sid=shared-value", "pref=dark"]);
    expect(isSharedCookie(cookie("sid", "shared-value"), shared)).toBe(true);
    expect(isSharedCookie(cookie("pref", "dark"), shared)).toBe(true);
    expect(isSharedCookie(cookie("theme", "light"), shared)).toBe(false);
  });

  test("a shared login only touches its own site; other sites keep the person's cookies", () => {
    const { cookies, shared } = startCookies(
      [
        {
          site: "example.com",
          cookies: [cookie("sid", "shared-sub", "app.example.com"), cookie("sid", "shared-other", ".other.test")],
          shared: true,
        },
      ],
      [cookie("sid", "own-other", ".other.test"), cookie("sid", "own-sub", "app.example.com")],
    );
    expect(cookies.map((c) => `${c.domain}:${c.value}`)).toEqual([
      ".other.test:own-other",
      "app.example.com:shared-sub",
    ]);
    expect(isSharedCookie(cookie("sid", "own-other", ".other.test"), shared)).toBe(false);
    expect(isSharedCookie(cookie("sid", "shared-sub", "app.example.com"), shared)).toBe(true);
  });

  test("the person's own imported login is applied before their session and is never tagged", () => {
    const { cookies, shared } = startCookies(
      [{ site: "example.com", cookies: [cookie("sid", "imported"), cookie("lang", "en")], shared: false }],
      [cookie("sid", "own-value")],
    );
    expect(cookies.map((c) => `${c.name}=${c.value}`)).toEqual(["lang=en", "sid=own-value"]);
    expect(shared.size).toBe(0);
  });

  test("a shared cookie the person later changed (signed in themselves) is theirs", () => {
    const { shared } = startCookies(
      [{ site: "example.com", cookies: [cookie("sid", "shared-value")], shared: true }],
      [],
    );
    expect(isSharedCookie(cookie("sid", "shared-value"), shared)).toBe(true);
    expect(isSharedCookie(cookie("sid", "new-own-value"), shared)).toBe(false);
    expect(ownCookies([cookie("sid", "shared-value"), cookie("other", "1")], shared).map((c) => c.name)).toEqual([
      "other",
    ]);
  });

  test("shared tags only cover the login's site, later logins win", () => {
    const tags = sharedCookieTags([
      { site: "example.com", cookies: [cookie("sid", "first"), cookie("x", "1", ".evil.test")], shared: true },
      { site: "example.com", cookies: [cookie("sid", "second")], shared: true },
    ]);
    expect([...tags.values()]).toEqual(["second"]);
  });

  test("partitioned cookies are distinct from unpartitioned ones", () => {
    const partitioned = cookie("sid", "p", ".example.com", {
      partitionKey: { topLevelSite: "https://top.test", hasCrossSiteAncestor: false },
    });
    const { cookies } = startCookies([], [cookie("sid", "u"), partitioned]);
    expect(cookies).toHaveLength(2);
  });
});

describe("cookie conversion", () => {
  test("host-only cookies are set by URL, domain cookies by domain; partition kept", () => {
    expect(cdpCookieParam(cookie("__Host-id", "1", "app.example.com"))).toEqual({
      name: "__Host-id",
      value: "1",
      path: "/",
      secure: true,
      httpOnly: true,
      url: "https://app.example.com/",
    });
    const param = cdpCookieParam(
      cookie("a", "1", ".example.com", {
        expires: 2_000_000_000,
        sameSite: "None",
        partitionKey: { topLevelSite: "https://top.test", hasCrossSiteAncestor: true },
      }),
    );
    expect(param).toMatchObject({ domain: ".example.com", expires: 2_000_000_000, sameSite: "None" });
    expect(param.partitionKey).toEqual({ topLevelSite: "https://top.test", hasCrossSiteAncestor: true });
  });

  test("CDP cookies convert back, session cookies without expiry", () => {
    expect(
      fromCdpCookie({
        name: "a",
        value: "1",
        domain: ".Example.com",
        path: "/",
        expires: -1,
        session: true,
        httpOnly: false,
        secure: true,
        sameSite: "Lax",
        partitionKey: { topLevelSite: "https://t.test", hasCrossSiteAncestor: false },
      }),
    ).toEqual({
      name: "a",
      value: "1",
      domain: ".example.com",
      path: "/",
      httpOnly: false,
      secure: true,
      sameSite: "Lax",
      partitionKey: { topLevelSite: "https://t.test", hasCrossSiteAncestor: false },
    });
    expect(fromCdpCookie({ name: 1 })).toBeNull();
  });
});

describe("sites and storage", () => {
  test("site matching covers the site and its subdomains only", () => {
    expect(cookieInSite(".example.com", "example.com")).toBe(true);
    expect(cookieInSite("app.example.com", "example.com")).toBe(true);
    expect(cookieInSite("badexample.com", "example.com")).toBe(false);
    expect(originInSite("https://www.example.com", "example.com")).toBe(true);
    expect(originInSite("https://example.org", "example.com")).toBe(false);
  });

  test("a cookie domain is in its site with any case and with the trailing FQDN dot", () => {
    // The same table as the worker's `hostBelongsToSite` (browser-store/registrable-domain.ts).
    const table: Array<[string, boolean]> = [
      [".example.com", true],
      ["notexample.com", false],
      ["EXAMPLE.com.", true],
      ["a.example.com", true],
      ["example.com", true],
    ];
    for (const [domain, inSite] of table)
      expect([domain, cookieInSite(domain, "example.com")]).toEqual([domain, inSite]);
  });

  test("visited origins keep the newest 50", () => {
    const visited = new VisitedOrigins();
    for (let i = 0; i < 60; i += 1) visited.visit(`https://s${i}.test`);
    visited.visit("https://s20.test");
    expect(visited.list()).toHaveLength(50);
    expect(visited.list()[0]).toBe("https://s20.test");
    expect(visited.list()).not.toContain("https://s5.test");
  });

  test("export uses live storage for open origins and cached storage for other visited ones", () => {
    const live = new Map([["https://a.test", [["k", "live"]] as Array<[string, string]>]]);
    const cached = new Map([
      ["https://a.test", [["k", "old"]] as Array<[string, string]>],
      ["https://b.test", [["k", "b"]] as Array<[string, string]>],
      ["https://gone.test", [["k", "x"]] as Array<[string, string]>],
    ]);
    expect(exportLocalStorage(live, cached, ["https://b.test", "https://a.test"])).toEqual([
      { origin: "https://a.test", items: [["k", "live"]] },
      { origin: "https://b.test", items: [["k", "b"]] },
    ]);
  });

  test("export leaves out an item too large to restore and an origin left empty by it", () => {
    const live = new Map([
      [
        "https://a.test",
        [
          ["k", "v"],
          ["blob", "x".repeat(1_000_001)],
        ] as Array<[string, string]>,
      ],
      ["https://b.test", [["blob", "x".repeat(1_000_001)]] as Array<[string, string]>],
    ]);
    expect(exportLocalStorage(live, new Map(), [])).toEqual([{ origin: "https://a.test", items: [["k", "v"]] }]);
  });
});

describe("showable tab urls", () => {
  test("web pages, blank tabs and the network error page only", () => {
    for (const url of ["", "about:blank", "about:blank#blocked", "https://a.example/x", "http://127.0.0.1:8099/"]) {
      expect(isShowableTabUrl(url)).toBe(true);
    }
    expect(isShowableTabUrl("chrome-error://chromewebdata/")).toBe(true);
    for (const url of [
      "chrome://settings/",
      "chrome://newtab/",
      "devtools://devtools/bundled/inspector.html",
      "chrome-extension://abc/x.html",
      "file:///etc/hostname",
      "view-source:https://a.example/",
      "data:text/html,hi",
      "blob:https://a.example/1",
      "about:settings",
      "javascript:alert(1)",
    ]) {
      expect(isShowableTabUrl(url)).toBe(false);
    }
  });
});

describe("hosts the resolver rules block", () => {
  const rules = [
    "MAP api.stripe.com ~NOTFOUND",
    "MAP api.stripe.com. ~NOTFOUND",
    "MAP sites.example ~NOTFOUND",
    "MAP *.sites.example ~NOTFOUND",
    "MAP *.sites.example. ~NOTFOUND",
  ];

  test("an exact rule blocks only that host, in any case, with or without the trailing dot", () => {
    expect(hostBlockedByRules("api.stripe.com", rules)).toBe(true);
    expect(hostBlockedByRules("API.Stripe.COM", rules)).toBe(true);
    expect(hostBlockedByRules("api.stripe.com.", rules)).toBe(true);
    expect(hostBlockedByRules("stripe.com", rules)).toBe(false);
    expect(hostBlockedByRules("dashboard.api.stripe.com", rules)).toBe(false);
    expect(hostBlockedByRules("notapi.stripe.com", rules)).toBe(false);
  });

  test("a wildcard rule blocks every subdomain, not the bare domain or a lookalike", () => {
    expect(hostBlockedByRules("site.sites.example", rules)).toBe(true);
    expect(hostBlockedByRules("a.b.SITES.example.", rules)).toBe(true);
    expect(hostBlockedByRules("sites.example", rules)).toBe(true); // its own exact rule
    expect(hostBlockedByRules("sites.example", ["MAP *.sites.example ~NOTFOUND"])).toBe(false);
    expect(hostBlockedByRules("notsites.example", rules)).toBe(false);
    expect(hostBlockedByRules("sites.example.evil.com", rules)).toBe(false);
  });

  test("no rules, an empty host or a rule of another shape blocks nothing", () => {
    expect(hostBlockedByRules("api.stripe.com", [])).toBe(false);
    expect(hostBlockedByRules("", rules)).toBe(false);
    expect(hostBlockedByRules("api.stripe.com", ["MAP api.stripe.com 1.2.3.4"])).toBe(false);
  });

  test("a page's blocked host is named without case or trailing dot; other urls name none", () => {
    expect(blockedHostOf("https://Site.Sites.Example./x?y=1", rules)).toBe("site.sites.example");
    expect(blockedHostOf("https://example.com/", rules)).toBeNull();
    expect(blockedHostOf("chrome-error://chromewebdata/", rules)).toBeNull();
    expect(blockedHostOf("not a url", rules)).toBeNull();
  });
});
