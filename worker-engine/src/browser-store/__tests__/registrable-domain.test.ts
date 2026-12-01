import { describe, expect, test } from "bun:test";
import {
  hostBelongsToSite,
  isUnclearSiteHost,
  loginSiteUnclear,
  normalizeHost,
  registrableDomain,
  registrableSiteOf,
} from "../registrable-domain.ts";

describe("registrable site", () => {
  test("reports whether the last-two-labels fallback decided the site", () => {
    expect(registrableSiteOf("www.bbc.co.uk")).toEqual({ site: "bbc.co.uk", fallback: false });
    expect(registrableSiteOf("the-internet.herokuapp.com")).toEqual({
      site: "the-internet.herokuapp.com",
      fallback: false,
    });
    expect(registrableSiteOf("app.slack.com")).toEqual({ site: "slack.com", fallback: true });
    expect(registrableSiteOf("10.0.0.1")).toEqual({ site: "10.0.0.1", fallback: false });
    expect(registrableSiteOf("co.uk")).toBeNull();
    expect(registrableDomain("shop.bbc.co.xx")).toBe("co.xx");
  });

  test("a fallback site under an unlisted country second level is unclear", () => {
    for (const host of ["bbc.co.xx", "shop.bbc.co.xx", "www.store.com.zz", "a.b.gov.qq", ".bbc.ac.xx", "x.y.gv.at"]) {
      expect(isUnclearSiteHost(host)).toBe(true);
    }
  });

  test("listed suffixes, two-label hosts, generic TLDs and plain country sites are clear", () => {
    for (const host of [
      "www.bbc.co.uk",
      "example.co",
      "app.slack.com",
      "www.github.io",
      "mail.google.de",
      "app.posthog.io",
      "10.0.0.1",
      "localhost",
    ]) {
      expect(isUnclearSiteHost(host)).toBe(false);
    }
  });

  test("a login is unclear when its site or any cookie domain is", () => {
    expect(loginSiteUnclear("co.xx", [{ domain: ".bbc.co.xx" }])).toBe(true);
    expect(loginSiteUnclear("slack.com", [{ domain: ".slack.com" }, { domain: "app.slack.com" }])).toBe(false);
  });
});

describe("sharing an unclear site", () => {
  test("a tenant of an unlisted hosting platform may be saved for oneself but never shared", () => {
    const cookies = [{ domain: "x.up.railway.app" }];
    expect(loginSiteUnclear("railway.app", cookies)).toBe(false);
    expect(loginSiteUnclear("railway.app", cookies, { sharing: true })).toBe(true);
  });

  test("an ordinary site's login can be shared, host-only cookies on www or an app subdomain included", () => {
    expect(loginSiteUnclear("github.com", [{ domain: ".github.com" }], { sharing: true })).toBe(false);
    expect(loginSiteUnclear("github.com", [{ domain: "www.github.com" }], { sharing: true })).toBe(false);
    expect(
      loginSiteUnclear("example.com", [{ domain: "app.example.com" }, { domain: ".example.com" }], { sharing: true }),
    ).toBe(false);
    expect(loginSiteUnclear("notion.so", [{ domain: "www.notion.so" }], { sharing: true })).toBe(false);
  });
});

describe("hosts and sites", () => {
  test("a host belongs to a site the way a browser reads it: case, leading and trailing dots aside", () => {
    const table: Array<[string, string, boolean]> = [
      [".example.com", "example.com", true],
      ["notexample.com", "example.com", false],
      ["EXAMPLE.com.", "example.com", true],
      ["a.example.com", "example.com", true],
      ["a.example.com", "Example.COM.", true],
      ["example.com.evil.org", "example.com", false],
      ["", "example.com", false],
    ];
    for (const [host, site, belongs] of table)
      expect([host, site, hostBelongsToSite(host, site)]).toEqual([host, site, belongs]);
  });

  test("normalizes hosts as a browser would, and refuses what is not a host name", () => {
    expect(normalizeHost("2130706433")).toBe("127.0.0.1");
    expect(normalizeHost("0x7f.0.0.1")).toBe("127.0.0.1");
    // A short IPv4 form fills the missing octets as zeros, as `URL` does.
    expect(normalizeHost("1.2.3")).toBe("1.2.0.3");
    expect(normalizeHost("[::1]")).toBeNull();
    expect(normalizeHost("::1")).toBeNull();
    expect(normalizeHost(".WWW.Example.COM.")).toBe("www.example.com");
    expect(normalizeHost("a b.com")).toBeNull();
    expect(normalizeHost(`${"a".repeat(64)}.com`)).toBeNull();
  });

  test("site callers normalize before naming the site, so a dotted or upper-case site reads the same", () => {
    const host = normalizeHost("APP.Example.COM.");
    expect(host).toBe("app.example.com");
    expect(registrableDomain(host ?? "")).toBe("example.com");
    expect(loginSiteUnclear("Railway.App.", [{ domain: "x.up.railway.app" }], { sharing: true })).toBe(true);
    expect(loginSiteUnclear("GitHub.com.", [{ domain: ".github.com" }], { sharing: true })).toBe(false);
  });
});
