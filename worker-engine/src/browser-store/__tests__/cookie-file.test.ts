import { describe, expect, test } from "bun:test";
import { BROWSER_LOGIN_IMPORT_LIMITS } from "@/shared/browser-contract.ts";
import { CookieFileError, isGoogleAuthCookie, parseCookieFile } from "../cookie-file.ts";
import { normalizeHost, registrableDomain } from "../registrable-domain.ts";

const NOW_MS = Date.UTC(2026, 9, 23);
const NOW_S = NOW_MS / 1000;
const SECRET = "fixture-secret-cookie-value-7c1d";

function editorCookie(fields: Record<string, unknown> = {}) {
  return {
    domain: ".github.com",
    expirationDate: NOW_S + 3600,
    hostOnly: false,
    httpOnly: true,
    name: "user_session",
    path: "/",
    sameSite: "lax",
    secure: true,
    session: false,
    storeId: "0",
    value: SECRET,
    ...fields,
  };
}

function json(rows: unknown[]): string {
  return JSON.stringify(rows);
}

function rejection(text: string): CookieFileError {
  try {
    parseCookieFile(text, NOW_MS);
  } catch (error) {
    if (error instanceof CookieFileError) return error;
    throw error;
  }
  throw new Error("expected the file to be rejected");
}

describe("cookie file parser — Cookie-Editor / EditThisCookie JSON", () => {
  test("maps the extension fields onto CDP cookies, grouped by site", () => {
    const parsed = parseCookieFile(
      json([
        editorCookie(),
        editorCookie({ name: "_gh_sess", domain: "github.com", hostOnly: true, sameSite: "no_restriction" }),
        editorCookie({ name: "logged_in", session: true, expirationDate: undefined, sameSite: "unspecified" }),
        editorCookie({ name: "sid", domain: "www.bbc.co.uk", hostOnly: true, sameSite: "strict", httpOnly: false }),
      ]),
      NOW_MS,
    );
    expect(parsed.format).toBe("json");
    expect(parsed.cookie_count).toBe(4);
    expect(parsed.sites.map((group) => group.site)).toEqual(["bbc.co.uk", "github.com"]);
    const github = parsed.sites[1]?.cookies ?? [];
    expect(github[0]).toEqual({
      name: "user_session",
      value: SECRET,
      domain: ".github.com",
      path: "/",
      expires: NOW_S + 3600,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    });
    expect(github[1]).toMatchObject({ name: "_gh_sess", domain: "github.com", sameSite: "None" });
    expect(github[2]).toMatchObject({ name: "logged_in", expires: -1 });
    expect(github[2]?.sameSite).toBeUndefined();
    expect(parsed.sites[0]?.cookies[0]).toMatchObject({ domain: "www.bbc.co.uk", sameSite: "Strict", httpOnly: false });
  });

  test("keeps a CHIPS partition key as CDP takes it", () => {
    const parsed = parseCookieFile(
      json([
        editorCookie({ partitionKey: { topLevelSite: "https://example.com", hasCrossSiteAncestor: true } }),
        editorCookie({ name: "b", partitionKey: "https://example.org" }),
      ]),
      NOW_MS,
    );
    const cookies = parsed.sites[0]?.cookies ?? [];
    expect(cookies[0]?.partitionKey).toEqual({ topLevelSite: "https://example.com", hasCrossSiteAncestor: true });
    expect(cookies[1]?.partitionKey).toEqual({ topLevelSite: "https://example.org", hasCrossSiteAncestor: false });
    expect(rejection(json([editorCookie({ partitionKey: { topLevelSite: "javascript:x" } })])).code).toBe(
      "invalid_partition_key",
    );
  });

  test("skips Google's device-bound sign-in cookies and counts them", () => {
    const parsed = parseCookieFile(
      json([
        editorCookie({ name: "SID", domain: ".google.com" }),
        editorCookie({ name: "__Secure-1PSID", domain: ".google.com" }),
        editorCookie({ name: "__Secure-3PSIDCC", domain: ".google.co.uk" }),
        editorCookie({ name: "SAPISID", domain: ".youtube.com" }),
        editorCookie({ name: "NID", domain: ".google.com", httpOnly: true }),
        editorCookie({ name: "PREF", domain: ".youtube.com" }),
        editorCookie({ name: "SID", domain: ".github.com" }),
      ]),
      NOW_MS,
    );
    expect(parsed.google_skipped).toBe(5);
    expect(parsed.cookie_count).toBe(2);
    expect(parsed.sites.map((group) => group.site)).toEqual(["github.com", "youtube.com"]);
    expect(isGoogleAuthCookie("google.com", "__Secure-STRP")).toBe(true);
    expect(isGoogleAuthCookie("googleusercontent.com", "SID")).toBe(false);
  });

  test("the Google skip reads the cookie's site, whatever host under it is named", () => {
    const table: Array<[string, string, boolean]> = [
      ["youtube.com", "SAPISID", true],
      ["accounts.google.com", "LSID", true],
      [".accounts.google.co.uk", "__Secure-1PSID", true],
      ["Accounts.Google.com.", "SID", true],
      ["notgoogle.com", "SID", false],
      ["google.evil.com", "SID", false],
      ["youtube.com", "PREF", false],
    ];
    for (const [host, name, skipped] of table)
      expect([host, name, isGoogleAuthCookie(host, name)]).toEqual([host, name, skipped]);
  });

  test("drops expired cookies, clamps far-future expiry to 400 days, and lets a later duplicate win", () => {
    const parsed = parseCookieFile(
      json([
        editorCookie({ name: "old", expirationDate: NOW_S - 10 }),
        editorCookie({ name: "far", expirationDate: NOW_S + 10 * 365 * 86400 }),
        editorCookie({ name: "dup", value: "first" }),
        editorCookie({ name: "dup", value: "second" }),
      ]),
      NOW_MS,
    );
    expect(parsed.expired_skipped).toBe(1);
    const cookies = parsed.sites[0]?.cookies ?? [];
    expect(cookies.map((cookie) => cookie.name)).toEqual(["far", "dup"]);
    expect(cookies[0]?.expires).toBe(NOW_S + 400 * 86400);
    expect(cookies[1]?.value).toBe("second");
  });

  test("enforces the __Host- and __Secure- prefix rules and sameSite=None needing Secure", () => {
    const ok = parseCookieFile(
      json([editorCookie({ name: "__Host-session", domain: "github.com", hostOnly: true })]),
      NOW_MS,
    );
    expect(ok.cookie_count).toBe(1);
    for (const fields of [
      { name: "__Host-a", domain: ".github.com", hostOnly: false },
      { name: "__Host-b", domain: "github.com", hostOnly: true, path: "/app" },
      { name: "__Host-c", domain: "github.com", hostOnly: true, secure: false, sameSite: "lax" },
      { name: "__Secure-d", secure: false, sameSite: "lax" },
    ]) {
      expect(rejection(json([editorCookie(fields)])).code).toBe("invalid_prefix");
    }
    expect(rejection(json([editorCookie({ secure: false, sameSite: "no_restriction" })])).code).toBe(
      "same_site_none_insecure",
    );
  });

  test("rejects public-suffix and malformed domains; keeps hosting-platform tenants apart", () => {
    expect(rejection(json([editorCookie({ domain: ".co.uk" })])).code).toBe("public_suffix_domain");
    expect(rejection(json([editorCookie({ domain: ".com" })])).code).toBe("public_suffix_domain");
    expect(rejection(json([editorCookie({ domain: "herokuapp.com" })])).code).toBe("public_suffix_domain");
    expect(rejection(json([editorCookie({ domain: "localhost" })])).code).toBe("public_suffix_domain");
    expect(rejection(json([editorCookie({ domain: "evil.com/path" })])).code).toBe("invalid_domain");
    expect(rejection(json([editorCookie({ domain: "a..b.com" })])).code).toBe("invalid_domain");
    const tenants = parseCookieFile(
      json([
        editorCookie({ domain: "the-internet.herokuapp.com", hostOnly: true }),
        editorCookie({ domain: "other.herokuapp.com", hostOnly: true }),
      ]),
      NOW_MS,
    );
    expect(tenants.sites.map((group) => group.site)).toEqual(["other.herokuapp.com", "the-internet.herokuapp.com"]);
  });

  test("errors name the 1-based row and never the cookie's name or value", () => {
    const rows = [editorCookie(), editorCookie(), editorCookie({ name: "bad name", value: SECRET })];
    const error = rejection(json(rows));
    expect(error.code).toBe("invalid_name");
    expect(error.row).toBe(3);
    expect(error.message).toBe("Row 3: the cookie name isn't valid.");
    expect(error.message).not.toContain(SECRET);
    expect(error.message).not.toContain("bad name");

    const badValue = rejection(json([editorCookie({ value: `${SECRET};injected` })]));
    expect(badValue).toMatchObject({ code: "invalid_value", row: 1 });
    expect(badValue.message).not.toContain(SECRET);
    expect(rejection(json([editorCookie(), "not a cookie"])).row).toBe(2);
    expect(rejection(json([editorCookie({ expirationDate: "soon" })])).code).toBe("invalid_expiry");
    expect(rejection(json([editorCookie({ sameSite: "sometimes" })])).code).toBe("invalid_same_site");
    expect(rejection(json([editorCookie({ path: "app" })])).code).toBe("invalid_path");
    expect(rejection(json([editorCookie({ secure: "yes" })])).code).toBe("invalid_flag");
  });

  test("caps value size, cookie count and file size", () => {
    const longValue = "v".repeat(BROWSER_LOGIN_IMPORT_LIMITS.maxValueBytes + 1);
    expect(rejection(json([editorCookie({ value: longValue })])).code).toBe("value_too_long");
    const many = Array.from({ length: BROWSER_LOGIN_IMPORT_LIMITS.maxCookies + 1 }, (_, i) =>
      editorCookie({ name: `c${i}`, value: "" }),
    );
    expect(rejection(json(many)).code).toBe("too_many_cookies");
    expect(rejection(" ".repeat(BROWSER_LOGIN_IMPORT_LIMITS.maxBodyBytes + 1)).code).toBe("too_large");
    expect(rejection("   ").code).toBe("empty");
    expect(rejection("[]").code).toBe("empty");
    expect(rejection("{not json").code).toBe("unknown_format");
    expect(rejection('{"cookies": []}').code).toBe("unknown_format");
  });
});

describe("cookie file parser — Netscape cookies.txt", () => {
  const exp = String(NOW_S + 7200);

  test("reads domain cookies, host-only cookies, #HttpOnly_ lines and empty values", () => {
    const text = [
      "# Netscape HTTP Cookie File",
      "# This is a generated file! Do not edit.",
      "",
      `.github.com\tTRUE\t/\tTRUE\t${exp}\tuser_session\t${SECRET}`,
      `#HttpOnly_github.com\tFALSE\t/\tTRUE\t0\t_gh_sess\tabc`,
      `github.com\tFALSE\t/\tFALSE\t${exp}\tempty`,
    ].join("\r\n");
    const parsed = parseCookieFile(text, NOW_MS);
    expect(parsed.format).toBe("netscape");
    expect(parsed.sites).toHaveLength(1);
    const cookies = parsed.sites[0]?.cookies ?? [];
    expect(cookies[0]).toEqual({
      name: "user_session",
      value: SECRET,
      domain: ".github.com",
      path: "/",
      expires: NOW_S + 7200,
      httpOnly: false,
      secure: true,
    });
    expect(cookies[1]).toMatchObject({ name: "_gh_sess", domain: "github.com", httpOnly: true, expires: -1 });
    expect(cookies[2]).toMatchObject({ name: "empty", value: "" });
  });

  test("names the line number of a malformed line and refuses non-cookie text", () => {
    const text = [
      "# Netscape HTTP Cookie File",
      `.github.com\tTRUE\t/\tTRUE\t${exp}\ta\tb`,
      `.github.com\tMAYBE\t/\tTRUE\t${exp}\tc\t${SECRET}`,
    ].join("\n");
    const error = rejection(text);
    expect(error).toMatchObject({ code: "invalid_flag", row: 3 });
    expect(error.message).not.toContain(SECRET);
    expect(rejection(`.github.com\tTRUE\t/\tTRUE\t${exp}\ta\tb\nnot a cookie line`)).toMatchObject({
      code: "wrong_field_count",
      row: 2,
    });
    expect(rejection("hello, these are my cookies").code).toBe("unknown_format");
  });
});

describe("registrable domain", () => {
  test("handles single-label TLDs, multi-label suffixes, hosting platforms, IPs and IDNs", () => {
    expect(registrableDomain("www.github.com")).toBe("github.com");
    expect(registrableDomain("a.b.bbc.co.uk")).toBe("bbc.co.uk");
    expect(registrableDomain("shop.example.com.au")).toBe("example.com.au");
    expect(registrableDomain("me.github.io")).toBe("me.github.io");
    expect(registrableDomain("x.me.github.io")).toBe("me.github.io");
    expect(registrableDomain("10.0.0.1")).toBe("10.0.0.1");
    expect(registrableDomain("co.uk")).toBeNull();
    expect(registrableDomain("github.io")).toBeNull();
    expect(normalizeHost(".Bücher.Example.")).toBe("xn--bcher-kva.example");
    expect(normalizeHost("user@host.com")).toBeNull();
    expect(normalizeHost("host.com:8080")).toBeNull();
  });
});
