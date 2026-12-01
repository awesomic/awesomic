import { scrubConnectTokens } from "@/connect/scrub.ts";

/**
 * URL credential redaction shared by request logging and Sentry. The Connect
 * token scrubber is intentionally the only dependency so every credential
 * prefix is removed at the same text boundary.
 *
 * Moved out of `api/middleware/error-handler.ts` so `monitoring/sentry.ts` can
 * reuse it without creating an import cycle: `error-handler.ts` already
 * imports `captureRequestError` FROM `sentry.ts`, so a `sentry.ts` that
 * imported these helpers back from `error-handler.ts` would close a loop.
 * `error-handler.ts` re-exports everything here so its existing callers keep
 * working unchanged.
 */

/**
 * Query parameters whose VALUE is a credential wherever it appears.
 *
 * Studio's own URLs only ever carry `access_token` (added so EventSource can
 * authenticate over SSE). The rest of this list exists because `browse_url`
 * hands this helper arbitrary user-supplied URLs, where a signed link or an
 * API key in the query string is ordinary. Matching is case-insensitive.
 */
export const CREDENTIAL_QUERY_PARAMS = new Set([
  "access_token",
  "code",
  "state",
  "client_secret",
  "token",
  "id_token",
  "refresh_token",
  "auth",
  "authorization",
  "api_key",
  "apikey",
  "key",
  "password",
  "secret",
  "signature",
  "sig",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "x-goog-signature",
]);

const SITE_ACCESS_GRANT_PATH = "/__studio_access";
const SITE_ACCESS_GRANT_QUERY_PARAM = "t";

/** `scheme://userinfo@` — the credential form that survives a failed URL parse. */
const LEXICAL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/?#\s@]*@/gi;

/** `?name=value`, `&name=value`, `#name=value` in a string that is not a parsable URL. */
const LEXICAL_PARAM = /([?&#])([^=&#\s]+)=([^&#\s]*)/g;

/** Personal invitation tokens are credentials when carried in these route paths. */
const INVITE_TOKEN_PATH = /(^|\/)invites\/[^/]+\/(?=(?:validate|register|accept)(?:[/?#\s]|$))/gi;

/** A Trends live-preview link carries its signed access token as the first path segment. */
const GALLERY_PREVIEW_TOKEN_PATH = /(^|\/)gallery-preview\/[^/?#\s]+/gi;

/** A lifecycle email's result preview link carries its signed bearer token as the image name. */
const EMAIL_ASSET_TOKEN_PATH = /(^|\/)email-assets\/[^/?#\s]+/gi;

/** Credential-bearing path segments, redacted wherever a path or URL is logged. */
export function redactPathSecrets(path: string): string {
  return path
    .replace(INVITE_TOKEN_PATH, "$1invites/REDACTED/")
    .replace(GALLERY_PREVIEW_TOKEN_PATH, "$1gallery-preview/REDACTED")
    .replace(EMAIL_ASSET_TOKEN_PATH, "$1email-assets/REDACTED");
}

/**
 * Best-effort redaction for input that `new URL()` rejects.
 *
 * `https://alice:hunter2@` is not a parsable URL, but it is very much a
 * credential, and `browse_url` reports failures for whatever the user typed —
 * including the inputs that failed validation precisely because they were
 * malformed. Returning such input verbatim would hand the password to Sentry,
 * so the structural forms are stripped lexically instead.
 */
function redactCredentialFormsLexically(text: string): string {
  return redactPathSecrets(text.replace(LEXICAL_USERINFO, "$1REDACTED@")).replace(
    LEXICAL_PARAM,
    (match, sep: string, name: string, _value: string) =>
      CREDENTIAL_QUERY_PARAMS.has(name.toLowerCase()) ? `${sep}${name}=REDACTED` : match,
  );
}

/**
 * Strip credentials from a URL so they don't end up in logs — the single owner
 * of that rule; any token-bearing query param is added to
 * `CREDENTIAL_QUERY_PARAMS`, never logged raw and never redacted by a second
 * copy of this logic.
 *
 * Two disclosure shapes, because two kinds of URL reach here. Studio's own
 * request URLs carry `?access_token=`. `browse_url` reports failures for URLs
 * the user typed, which can also carry `https://user:password@host/` userinfo
 * and signed-URL tokens — those reach Sentry through the logger, so they are
 * stripped here rather than at each call site.
 */
export function redactUrlSecrets(rawUrl: string): string {
  try {
    return redactParsedUrl(new URL(rawUrl)).toString();
  } catch {
    // A request path or a span's `http.target` (`/callback?co%64e=…`, and a
    // valid `//double/slash` path) is not a URL; its query is still decoded
    // and matched like one.
    if (rawUrl.startsWith("/")) return redactRelativeReference(rawUrl);
    // Not parsable — still redact the structural credential forms rather than
    // handing the raw input to telemetry.
    return redactCredentialFormsLexically(rawUrl);
  }
}

/**
 * Starts from exactly the lexical pass a relative reference always got, then only
 * replaces more spans, so it never shows more than that pass: the query is redacted
 * pair by pair (raw bytes kept) when a pair's DECODED name is a credential, so an
 * encoded name (`co%64e`) matches `CREDENTIAL_QUERY_PARAMS` as in a parsed URL (the
 * access-grant rule checks the route the raw path resolves to), and a data-bearing
 * fragment is dropped as in `redactParsedUrl`.
 */
function redactRelativeReference(reference: string): string {
  const route = resolveRelativePath(reference.split(/[?#]/, 1)[0] ?? reference);
  const lexical = redactCredentialFormsLexically(reference);
  const hashAt = lexical.indexOf("#");
  const beforeHash = hashAt === -1 ? lexical : lexical.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : lexical.slice(hashAt);
  const queryAt = beforeHash.indexOf("?");
  let redacted = beforeHash;
  if (queryAt !== -1) {
    const pairs = beforeHash
      .slice(queryAt + 1)
      .split("&")
      .map((pair) => {
        const eq = pair.indexOf("=");
        const rawName = eq === -1 ? pair : pair.slice(0, eq);
        return isCredentialQueryParam(route, decodeQueryName(rawName)) ? `${rawName}=REDACTED` : pair;
      });
    redacted = `${beforeHash.slice(0, queryAt)}?${pairs.join("&")}`;
  }
  return redacted + (hash.includes("=") ? "#REDACTED" : hash);
}

function decodeQueryName(rawName: string): string {
  try {
    return decodeURIComponent(rawName.replace(/\+/g, " "));
  } catch {
    return rawName;
  }
}

function resolveRelativePath(path: string): string {
  try {
    return new URL(path.startsWith("//") ? path.slice(1) : path, "http://relative.invalid").pathname;
  } catch {
    return path;
  }
}

function isCredentialQueryParam(pathname: string, name: string): boolean {
  const normalizedName = name.toLowerCase();
  return (
    CREDENTIAL_QUERY_PARAMS.has(normalizedName) ||
    (pathname === SITE_ACCESS_GRANT_PATH && normalizedName === SITE_ACCESS_GRANT_QUERY_PARAM)
  );
}

function redactParsedUrl(u: URL): URL {
  if (u.username || u.password) {
    u.username = "REDACTED";
    u.password = "";
  }
  for (const name of [...u.searchParams.keys()]) {
    if (isCredentialQueryParam(u.pathname, name)) u.searchParams.set(name, "REDACTED");
  }
  u.pathname = redactPathSecrets(u.pathname);
  // Fragments get blunter treatment than query params, on purpose. The OAuth
  // implicit flow returns `#access_token=...`, and a fragment's key names are
  // not a set we can enumerate the way `CREDENTIAL_QUERY_PARAMS` enumerates
  // query names. So any fragment carrying data (`=`) is dropped wholesale,
  // while a plain navigational anchor (`#install`, `#section-2`) survives —
  // the value of a fragment's data in a log line is far below the cost of
  // shipping someone's access token to telemetry.
  if (u.hash.includes("=")) {
    u.hash = "REDACTED";
  }
  return u;
}

/**
 * A URL embedded in free text. Stops at whitespace and at the bracket/quote
 * characters that wrap a URL in prose or JSON, so the match is the URL and not
 * the rest of the sentence.
 *
 * Two exceptions to that delimiter set, because both are legal URL syntax that
 * the blunt version truncated — and a truncated match is worse than no match:
 * the credential-bearing tail survives into telemetry while the prefix looks
 * handled.
 *
 * 1. An IPv6 host is bracketed by RFC 3986 (`https://[::1]/cb?access_token=…`),
 *    so `[` and `]` are allowed in the authority position only.
 * 2. Parentheses are legal path/query characters (`/api(v1)?token=…`). They are
 *    allowed after the authority, but only balanced: a trailing `)` that closes
 *    prose punctuation ("see https://host/p (here)") must stay outside the match.
 */
const URL_IN_TEXT =
  /https?:\/\/(?:\[[0-9a-f:.]+\]|[^\s'"<>()[\]{}\\^`|/?#]+)(?:[^\s'"<>[\]{}\\^`|]*?(?:\([^\s'"<>()[\]{}\\^`|]*\))?)*(?=[\s'"<>[\]{}\\^`|]|$)/gi;

/**
 * `scheme://userinfo@` for ANY scheme, applied after the `http(s)` pass above.
 *
 * Deliberately blunter than `redactUrlSecrets`: it drops the whole userinfo
 * component without parsing the rest, because outside `http(s)` there is no
 * per-scheme knowledge to apply — a query param named `key` means nothing
 * standard in `postgresql://`, but `user:pass@` means exactly one thing in
 * every scheme. The `http(s)` pass has already run, so a match here is a scheme
 * the first pass did not handle.
 *
 * The userinfo span deliberately allows `@` and runs greedily to the LAST one
 * before the path, because RFC 3986 ends userinfo there and a password may
 * legally contain `@`. Stopping at the first one redacted `pa@ss` to
 * `REDACTED@ss` and shipped the tail — the http pass never had this bug because
 * `new URL()` applies the same last-`@` rule for it.
 *
 * The leading `\b` keeps the scheme from matching mid-token, so a word that
 * merely ends in something scheme-shaped does not start a match. An already
 * redacted `https://REDACTED@host` is left alone for a simpler reason: the
 * first pass replaced its userinfo with a literal that contains no `@`.
 */
const ANY_SCHEME_USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/?#\s]*@/gi;

/**
 * Redact every URL appearing inside arbitrary text.
 *
 * Redacting a standalone `url` field is not enough on its own: a navigation
 * error message and its stack normally quote the URL that failed
 * (`net::ERR_NAME_NOT_RESOLVED at https://user:pass@host/`), so the same
 * credential rides along in the exception text. Anything that ships an error
 * message or stack to telemetry runs it through here first.
 *
 * Runs in two passes because two different things are being protected. The
 * first pass understands `http(s)` URLs fully — userinfo, credential query
 * params, data-bearing fragments — because those are the URLs Studio builds and
 * `browse_url` reports on. The second pass covers every OTHER scheme, where the
 * only credential form that exists in the syntax is `user:pass@`, and where
 * enumerating schemes would lose the same race the header list lost twice: the
 * set only grows after something leaks. `postgresql://` and `redis://` are the
 * ones that matter today (the worker hands both DSNs to the runtime), but the
 * rule is written to hold for whichever scheme is added next.
 */
export function redactUrlSecretsInText(text: string): string {
  return redactPathSecrets(
    scrubConnectTokens(text)
      .replace(URL_IN_TEXT, (match) => {
        // Sentence punctuation that trails a URL belongs to the prose, not the URL.
        const trailing = /[.,;:!?]+$/.exec(match)?.[0] ?? "";
        const url = trailing ? match.slice(0, -trailing.length) : match;
        return redactUrlSecrets(url) + trailing;
      })
      .replace(ANY_SCHEME_USERINFO, "$1REDACTED@"),
  );
}
