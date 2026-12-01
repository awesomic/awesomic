/**
 * Request bodies the worker sends the host, parsed once here. The shapes match
 * `BrowserState` / `BrowserLoginForStart` / `BrowserCookie` in
 * `browser/service-contract.ts` (pinned by a type test); the host keeps its own
 * copy because the VM bundle may import only the shared contract.
 */
import { isBrowserTabId } from "@/shared/browser-contract.ts";
import { HostError } from "./errors.ts";

export interface HostCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean };
}

export interface HostOriginStorage {
  origin: string;
  items: Array<[string, string]>;
}

export interface HostState {
  cookies: HostCookie[];
  local_storage: HostOriginStorage[];
  tabs: Array<{ tab_id: string; url: string; title: string }>;
}

export interface HostLogin {
  site: string;
  cookies: HostCookie[];
  /** Another member's project-shared login (tagged, applied last); false for the person's own import. */
  shared: boolean;
}

export interface StartBody {
  state: HostState | null;
  shared_logins: HostLogin[];
  locale: string;
  timezone: string;
  /** Chrome `--host-resolver-rules` entries; only `MAP <host> ~NOTFOUND`. */
  resolver_rules: string[];
  viewport: { width: number; height: number };
}

/** Request bodies stay well under this; the profile plaintext cap is 4 MB. */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_COOKIES = 6_000;
const MAX_COOKIE_VALUE = 4_096;
const MAX_ORIGINS = 200;
const MAX_ITEMS_PER_ORIGIN = 2_000;
const MAX_TABS = 50;
/** One localStorage item a saved state keeps; a larger one (a site's cache blob) is dropped, never fatal. */
const MAX_LOCAL_STORAGE_KEY = 1_024;
const MAX_LOCAL_STORAGE_VALUE = 1_000_000;

export function fitsLocalStorageItem(key: string, value: string): boolean {
  return key.length <= MAX_LOCAL_STORAGE_KEY && value.length <= MAX_LOCAL_STORAGE_VALUE;
}
const LOCALE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;
const TIMEZONE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,3}$/;
const RESOLVER_RULE_RE = /^MAP (?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.? ~NOTFOUND$/;
/** A registrable site as the worker computes it, e.g. `example.co.uk`. */
const SITE_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const COOKIE_DOMAIN_RE = /^\.?[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i;

function bad(message: string): HostError {
  return new HostError("browser_op_not_allowed", message);
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw bad(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function array(value: unknown, what: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw bad(`${what} must be an array`);
  if (value.length > max) throw bad(`${what} has too many entries`);
  return value;
}

function string(value: unknown, what: string, max: number): string {
  if (typeof value !== "string" || value.length > max) throw bad(`${what} must be a string`);
  return value;
}

export function parseSite(value: unknown): string {
  const site = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!SITE_RE.test(site) || site.length > 253) throw bad("site must be a registrable domain");
  return site;
}

function parseCookie(value: unknown): HostCookie {
  const c = record(value, "cookie");
  const domain = string(c.domain, "cookie.domain", 253);
  if (!COOKIE_DOMAIN_RE.test(domain)) throw bad("cookie.domain is invalid");
  const cookie: HostCookie = {
    name: string(c.name, "cookie.name", 256),
    value: string(c.value, "cookie.value", MAX_COOKIE_VALUE),
    domain: domain.toLowerCase(),
    path: string(c.path ?? "/", "cookie.path", 1_024) || "/",
    httpOnly: c.httpOnly === true,
    secure: c.secure === true,
  };
  if (!cookie.path.startsWith("/")) throw bad("cookie.path must start with /");
  if (typeof c.expires === "number" && Number.isFinite(c.expires) && c.expires > 0) cookie.expires = c.expires;
  if (c.sameSite === "Strict" || c.sameSite === "Lax" || c.sameSite === "None") cookie.sameSite = c.sameSite;
  if (c.partitionKey !== undefined && c.partitionKey !== null) {
    const key = record(c.partitionKey, "cookie.partitionKey");
    cookie.partitionKey = {
      topLevelSite: string(key.topLevelSite, "cookie.partitionKey.topLevelSite", 300),
      hasCrossSiteAncestor: key.hasCrossSiteAncestor === true,
    };
  }
  return cookie;
}

function parseOrigin(value: unknown): string {
  const raw = string(value, "origin", 300);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw bad("origin is invalid");
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== raw) throw bad("origin is invalid");
  return raw;
}

function parseState(value: unknown): HostState {
  const s = record(value, "state");
  const cookies = array(s.cookies ?? [], "state.cookies", MAX_COOKIES).map(parseCookie);
  const localStorage = array(s.local_storage ?? [], "state.local_storage", MAX_ORIGINS).map((entry) => {
    const e = record(entry, "local_storage entry");
    const items = array(e.items, "local_storage items", MAX_ITEMS_PER_ORIGIN)
      .map((item) => {
        const pair = array(item, "local_storage item", 2);
        return [
          string(pair[0], "local_storage key", Number.POSITIVE_INFINITY),
          string(pair[1], "local_storage value", Number.POSITIVE_INFINITY),
        ] as [string, string];
      })
      // A state saved before the export dropped oversized items still restores, minus those items.
      .filter(([key, item]) => fitsLocalStorageItem(key, item));
    return { origin: parseOrigin(e.origin), items };
  });
  const tabs = array(s.tabs ?? [], "state.tabs", MAX_TABS).map((entry) => {
    const t = record(entry, "tab");
    if (!isBrowserTabId(t.tab_id)) throw bad("tab.tab_id must be a tab id");
    return {
      tab_id: (t.tab_id as string).toLowerCase(),
      url: string(t.url, "tab.url", 8_192),
      title: string(t.title ?? "", "tab.title", 1_024),
    };
  });
  return { cookies, local_storage: localStorage, tabs };
}

export function parseResolverRules(value: unknown): string[] {
  const rules = array(value ?? [], "resolver_rules", 2_000).map((rule) => string(rule, "resolver rule", 300).trim());
  for (const rule of rules) {
    if (!RESOLVER_RULE_RE.test(rule)) throw bad("resolver_rules has an entry that is not MAP <host> ~NOTFOUND");
  }
  return rules;
}

/**
 * Logins to inject. A login is another member's project-shared one unless it
 * says `shared: false` (the person's own import), so a missing flag tags it.
 */
export function parseLogins(value: unknown): HostLogin[] {
  return array(value ?? [], "shared_logins", 500).map((entry) => {
    const login = record(entry, "shared login");
    return {
      site: parseSite(login.site),
      cookies: array(login.cookies, "shared login cookies", MAX_COOKIES).map(parseCookie),
      shared: login.shared !== false,
    };
  });
}

export function parseStartBody(value: unknown): StartBody {
  const b = record(value, "body");
  const locale = string(b.locale ?? "en-US", "locale", 35);
  if (!LOCALE_RE.test(locale)) throw bad("locale is invalid");
  const timezone = string(b.timezone ?? "UTC", "timezone", 64);
  if (!TIMEZONE_RE.test(timezone)) throw bad("timezone is invalid");
  const viewport = record(b.viewport ?? { width: 1280, height: 800 }, "viewport");
  const width = viewport.width;
  const height = viewport.height;
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    !(width >= 200 && width <= 3840) ||
    !(height >= 200 && height <= 2400)
  ) {
    throw bad("viewport is invalid");
  }
  const logins = parseLogins(b.shared_logins);
  return {
    state: b.state === undefined || b.state === null ? null : parseState(b.state),
    shared_logins: logins,
    locale,
    timezone,
    resolver_rules: parseResolverRules(b.resolver_rules),
    viewport: { width: Math.round(width), height: Math.round(height) },
  };
}
