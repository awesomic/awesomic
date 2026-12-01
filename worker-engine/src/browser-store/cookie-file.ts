/**
 * The one parser for a cookie file a person uploads to Keychain → Browser
 * logins. Two formats: the JSON array the Cookie-Editor and EditThisCookie
 * extensions export, and Netscape `cookies.txt`.
 *
 * Strict: one malformed row rejects the whole file, and the error names the row
 * number and what is wrong — never a cookie name or value, so nothing secret can
 * reach a response or a log. Expired cookies are dropped; Google's sign-in
 * cookies are dropped and counted, because Google ties them to the device that
 * signed in and treats a replay elsewhere as a stolen session.
 */
import type { BrowserCookie } from "@/browser/service-contract.ts";
import { BROWSER_LOGIN_IMPORT_LIMITS } from "@/shared/browser-contract.ts";
import { normalizeHost, registrableDomain } from "./registrable-domain.ts";

/** Chrome keeps a cookie at most 400 days; a longer expiry is clamped to that. */
const MAX_COOKIE_LIFETIME_S = 400 * 24 * 60 * 60;
const MAX_NAME_BYTES = 256;
const MAX_PATH_LENGTH = 1024;

/** RFC 6265 `cookie-name` = HTTP token. */
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** Control characters and `;` cannot appear in a value a browser would accept. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const BAD_VALUE_RE = /[\u0000-\u001f\u007f;]/;

const GOOGLE_AUTH_COOKIE_NAMES: ReadonlySet<string> = new Set([
  "SID",
  "LSID",
  "HSID",
  "SSID",
  "APISID",
  "SAPISID",
  "SIDCC",
  "AEC",
  "NID",
  "__Secure-STRP",
]);
/** `__Secure-1PSID`, `__Secure-3PSIDTS`, `__Secure-1PSIDCC`, … */
const GOOGLE_SECURE_PSID_RE = /^__Secure-.*PSID/;
/** Registrable domains whose first label is google or youtube, on any suffix (`google.co.uk`). */
const GOOGLE_SITE_RE = /^(google|youtube)\./;

const COOKIE_FILE_ERRORS = {
  empty: "The file has no cookies in it.",
  too_large: "The file is larger than 1 MB.",
  too_many_cookies: `The file has more than ${BROWSER_LOGIN_IMPORT_LIMITS.maxCookies} cookies.`,
  unknown_format: "This isn't a cookie file we can read. Export cookies as JSON or as cookies.txt.",
  not_an_object: "this row isn't a cookie.",
  invalid_name: "the cookie name isn't valid.",
  invalid_value: "the cookie value has characters a browser can't store.",
  value_too_long: `the cookie value is longer than ${BROWSER_LOGIN_IMPORT_LIMITS.maxValueBytes} bytes.`,
  invalid_domain: "the domain isn't a website address.",
  public_suffix_domain: "the domain is a public suffix (like .com or .co.uk), not a website.",
  invalid_path: "the path must start with /.",
  invalid_expiry: "the expiry isn't a valid date.",
  invalid_same_site: "sameSite must be strict, lax or none.",
  same_site_none_insecure: "a sameSite=none cookie must be secure.",
  invalid_prefix: "a __Host- or __Secure- cookie breaks its prefix rules.",
  invalid_flag: "a true/false field has another value.",
  invalid_partition_key: "the partition key isn't valid.",
  wrong_field_count: "a cookies.txt line needs 7 tab-separated fields.",
} as const;
type CookieFileErrorCode = keyof typeof COOKIE_FILE_ERRORS;

/** A rejected file. `row` is 1-based: the array position, or the line number of cookies.txt. */
export class CookieFileError extends Error {
  constructor(
    readonly code: CookieFileErrorCode,
    readonly row: number | null = null,
  ) {
    super(row === null ? COOKIE_FILE_ERRORS[code] : `Row ${row}: ${COOKIE_FILE_ERRORS[code]}`);
    this.name = "CookieFileError";
  }
}

interface ParsedCookieFile {
  format: "json" | "netscape";
  /** One group per site (registrable domain), sites sorted. */
  sites: Array<{ site: string; cookies: BrowserCookie[] }>;
  cookie_count: number;
  google_skipped: number;
  expired_skipped: number;
}

export function parseCookieFile(text: string, nowMs: number = Date.now()): ParsedCookieFile {
  if (Buffer.byteLength(text, "utf8") > BROWSER_LOGIN_IMPORT_LIMITS.maxBodyBytes)
    throw new CookieFileError("too_large");
  const body = text.replace(/^﻿/, "").trim();
  if (!body) throw new CookieFileError("empty");
  const nowS = Math.floor(nowMs / 1000);
  const format = body.startsWith("[") ? "json" : "netscape";
  const rows = format === "json" ? jsonRows(body, nowS) : netscapeRows(body, nowS);

  let googleSkipped = 0;
  let expiredSkipped = 0;
  // Later rows replace earlier ones with the same identity, as a browser would.
  const kept = new Map<string, { site: string; cookie: BrowserCookie }>();
  for (const row of rows) {
    if (row.expired) {
      expiredSkipped++;
      continue;
    }
    if (isGoogleAuthCookie(row.site, row.cookie.name)) {
      googleSkipped++;
      continue;
    }
    const key = [row.cookie.name, row.cookie.domain, row.cookie.path, row.cookie.partitionKey?.topLevelSite ?? ""];
    kept.set(JSON.stringify(key), { site: row.site, cookie: row.cookie });
  }
  if (rows.length === 0) throw new CookieFileError("empty");

  const bySite = new Map<string, BrowserCookie[]>();
  for (const { site, cookie } of kept.values()) {
    const list = bySite.get(site) ?? [];
    list.push(cookie);
    bySite.set(site, list);
  }
  return {
    format,
    sites: [...bySite.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([site, cookies]) => ({ site, cookies })),
    cookie_count: kept.size,
    google_skipped: googleSkipped,
    expired_skipped: expiredSkipped,
  };
}

/** Whether a cookie is one of Google's device-bound sign-in cookies; `host` is its site or any host under it. */
export function isGoogleAuthCookie(host: string, name: string): boolean {
  const normalized = normalizeHost(host);
  const site = normalized ? registrableDomain(normalized) : null;
  if (!site || !GOOGLE_SITE_RE.test(site)) return false;
  return GOOGLE_AUTH_COOKIE_NAMES.has(name) || GOOGLE_SECURE_PSID_RE.test(name);
}

interface RowDraft {
  name: unknown;
  value: unknown;
  domain: unknown;
  /** True when the cookie is for the exact host only (no leading dot). */
  hostOnly: boolean;
  path: unknown;
  /** Seconds since epoch; null = session cookie. */
  expires: number | null;
  httpOnly: boolean;
  secure: boolean;
  sameSite: BrowserCookie["sameSite"];
  partitionKey: BrowserCookie["partitionKey"];
}

interface ParsedRow {
  site: string;
  cookie: BrowserCookie;
  expired: boolean;
}

function jsonRows(body: string, nowS: number): ParsedRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new CookieFileError("unknown_format");
  }
  if (!Array.isArray(parsed)) throw new CookieFileError("unknown_format");
  checkCount(parsed.length);
  return parsed.map((raw, index) => {
    const row = index + 1;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new CookieFileError("not_an_object", row);
    const item = raw as Record<string, unknown>;
    const session = item.session === true || item.expirationDate === undefined || item.expirationDate === null;
    const expires = session ? null : numberField(item.expirationDate, row);
    const domain = item.domain;
    const hostOnly =
      item.hostOnly === true || (item.hostOnly === undefined && typeof domain === "string" && !domain.startsWith("."));
    return finishRow(
      {
        name: item.name,
        value: item.value ?? "",
        domain,
        hostOnly,
        path: item.path ?? "/",
        expires,
        httpOnly: flagField(item.httpOnly, row),
        secure: flagField(item.secure, row),
        sameSite: sameSiteField(item.sameSite, row),
        partitionKey: partitionKeyField(item.partitionKey, row),
      },
      row,
      nowS,
    );
  });
}

function netscapeRows(body: string, nowS: number): ParsedRow[] {
  const out: ParsedRow[] = [];
  const lines = body.split(/\r?\n/);
  let cookieLines = 0;
  for (const [index, rawLine] of lines.entries()) {
    const row = index + 1;
    let line = rawLine;
    let httpOnly = false;
    if (line.startsWith("#HttpOnly_")) {
      httpOnly = true;
      line = line.slice("#HttpOnly_".length);
    } else if (!line.trim() || line.startsWith("#")) {
      continue;
    }
    const fields = line.split("\t");
    // A cookie with an empty value is often written without its trailing tab.
    if (fields.length !== 7 && fields.length !== 6) {
      // The first non-comment line decides whether this is cookies.txt at all.
      if (cookieLines === 0) throw new CookieFileError("unknown_format");
      throw new CookieFileError("wrong_field_count", row);
    }
    cookieLines++;
    checkCount(cookieLines);
    const [domain = "", includeSubdomains, path, secure, expiry, name, value = ""] = fields;
    const expirySeconds = numberField(expiry, row);
    out.push(
      finishRow(
        {
          name,
          value,
          domain,
          hostOnly: netscapeFlag(includeSubdomains, row) === false,
          path,
          expires: expirySeconds === 0 ? null : expirySeconds,
          httpOnly,
          secure: netscapeFlag(secure, row),
          sameSite: undefined,
          partitionKey: undefined,
        },
        row,
        nowS,
      ),
    );
  }
  return out;
}

function checkCount(count: number): void {
  if (count > BROWSER_LOGIN_IMPORT_LIMITS.maxCookies) throw new CookieFileError("too_many_cookies");
}

function finishRow(draft: RowDraft, row: number, nowS: number): ParsedRow {
  const { name, value } = draft;
  if (typeof name !== "string" || !COOKIE_NAME_RE.test(name) || Buffer.byteLength(name) > MAX_NAME_BYTES) {
    throw new CookieFileError("invalid_name", row);
  }
  if (typeof value !== "string" || BAD_VALUE_RE.test(value)) throw new CookieFileError("invalid_value", row);
  if (Buffer.byteLength(value, "utf8") > BROWSER_LOGIN_IMPORT_LIMITS.maxValueBytes) {
    throw new CookieFileError("value_too_long", row);
  }
  if (typeof draft.domain !== "string") throw new CookieFileError("invalid_domain", row);
  const host = normalizeHost(draft.domain);
  if (!host) throw new CookieFileError("invalid_domain", row);
  const site = registrableDomain(host);
  if (!site) throw new CookieFileError("public_suffix_domain", row);
  const path = draft.path;
  if (typeof path !== "string" || !path.startsWith("/") || path.length > MAX_PATH_LENGTH || BAD_VALUE_RE.test(path)) {
    throw new CookieFileError("invalid_path", row);
  }
  if (name.startsWith("__Secure-") && !draft.secure) throw new CookieFileError("invalid_prefix", row);
  if (name.startsWith("__Host-") && (!draft.secure || path !== "/" || !draft.hostOnly)) {
    throw new CookieFileError("invalid_prefix", row);
  }
  if (draft.sameSite === "None" && !draft.secure) throw new CookieFileError("same_site_none_insecure", row);

  let expires = -1;
  let expired = false;
  if (draft.expires !== null) {
    if (draft.expires <= 0) throw new CookieFileError("invalid_expiry", row);
    expired = draft.expires <= nowS;
    expires = Math.min(Math.floor(draft.expires), nowS + MAX_COOKIE_LIFETIME_S);
  }
  const cookie: BrowserCookie = {
    name,
    value,
    // CDP: a leading dot makes a domain cookie; the bare host makes a host-only one.
    domain: draft.hostOnly ? host : `.${host}`,
    path,
    expires,
    httpOnly: draft.httpOnly,
    secure: draft.secure,
    ...(draft.sameSite ? { sameSite: draft.sameSite } : {}),
    ...(draft.partitionKey ? { partitionKey: draft.partitionKey } : {}),
  };
  return { site, cookie, expired };
}

function numberField(raw: unknown, row: number): number {
  const value = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new CookieFileError("invalid_expiry", row);
  }
  return value;
}

function flagField(raw: unknown, row: number): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== "boolean") throw new CookieFileError("invalid_flag", row);
  return raw;
}

function netscapeFlag(raw: string | undefined, row: number): boolean {
  if (raw === "TRUE") return true;
  if (raw === "FALSE") return false;
  throw new CookieFileError("invalid_flag", row);
}

/** Cookie-Editor writes the chrome.cookies enum; some exporters write the HTTP spelling. */
function sameSiteField(raw: unknown, row: number): BrowserCookie["sameSite"] {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw new CookieFileError("invalid_same_site", row);
  switch (raw.toLowerCase()) {
    case "unspecified":
    case "":
      return undefined;
    case "no_restriction":
    case "none":
      return "None";
    case "lax":
      return "Lax";
    case "strict":
      return "Strict";
    default:
      throw new CookieFileError("invalid_same_site", row);
  }
}

/** CHIPS partition: chrome.cookies gives `{topLevelSite, hasCrossSiteAncestor?}`; kept as CDP takes it. */
function partitionKeyField(raw: unknown, row: number): BrowserCookie["partitionKey"] {
  if (raw === undefined || raw === null) return undefined;
  const topLevelSite = typeof raw === "string" ? raw : (raw as { topLevelSite?: unknown }).topLevelSite;
  const crossSite = typeof raw === "object" ? (raw as { hasCrossSiteAncestor?: unknown }).hasCrossSiteAncestor : false;
  if (typeof topLevelSite !== "string" || !/^https?:\/\/[^/]+$/.test(topLevelSite)) {
    throw new CookieFileError("invalid_partition_key", row);
  }
  if (crossSite !== undefined && typeof crossSite !== "boolean")
    throw new CookieFileError("invalid_partition_key", row);
  return { topLevelSite, hasCrossSiteAncestor: crossSite === true };
}
