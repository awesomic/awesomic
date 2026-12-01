import { rewritePreviewHtml } from "@/api/routes/runtime-preview-html.ts";
import { proxyRunnerPreview, rewriteLocation } from "@/api/routes/runtime-preview-proxy.ts";
import { sandboxCspFor } from "@/api/routes/sandbox-csp.ts";
import type { RuntimeRunnerTunnelBroker } from "@/runtime/runner-tunnel.ts";
import type { RuntimeServerStore } from "@/runtime/runtime-server-store.ts";
import type { RuntimeTokenStore } from "@/runtime/runtime-token-store.ts";

// Exported: this is the wire contract for every dev-server preview URL the
// worker mints (agent-dev-server.ts builds URLs against this exact prefix
// before this route ever parses them). A rename here must update both sides.
export const PREVIEW_PREFIX = "/runtime/preview/";

// An untrusted tenant app is proxied here on Studio's own origin, and it picks
// its own Content-Type. Force EVERY response into an OPAQUE origin (a `sandbox`
// directive WITHOUT `allow-same-origin`) so the previewed app can never read
// Studio cookies / reach /api / touch the parent frame, whatever type it claims
// (`application/xml` with an XHTML body runs script too). The decision is
// sandbox-csp.ts's fail-closed one; this policy only keeps
// allow-forms/popups/modals so a *running app* stays usable (a static artifact
// does not need them). nosniff is always set so a mislabeled body can't be
// sniffed into an active type.
//
// The document MIME types whose bodies are URL-rewritten under the token prefix.
// `image/svg+xml` is deliberately excluded (SVG is not re-anchored, only
// sandboxed).
const PREVIEW_REWRITABLE_MIME_TYPES = new Set(["text/html", "application/xhtml+xml"]);
const PREVIEW_DOCUMENT_CSP =
  "sandbox allow-scripts allow-forms allow-popups allow-modals; base-uri 'none'; object-src 'none'";

// --- CORS for the opaque-origin preview document (§5 #12 named contracts) ---
//
// The previewed app runs in an OPAQUE origin: the CSP `sandbox` directive above
// has no `allow-same-origin` (intentional isolation on the shared Studio host —
// do NOT add it). So the app's own client-side `fetch('/api/…')` is CROSS-ORIGIN
// and the browser stamps it `Origin: null`. Without CORS the browser blocks the
// response ("TypeError: Failed to fetch") even though the request reaches us.
// We therefore reflect the request Origin — including the literal string `null`
// — and allow credentials so the app's cookie-auth works inside the preview.
//
// Reflecting an arbitrary Origin (incl. `null`) together with
// `Access-Control-Allow-Credentials: true` is normally a serious CORS hole. It
// is acceptable HERE, and only here, because every preview request is gated by
// the audience-pinned `preview.route` token embedded in the URL path: a caller
// that does not already hold the token cannot reach the app at all, and the only
// credential in play is the previewed APP's own session cookie — scoped to this
// preview's path prefix by `rewritePreviewSetCookie`, never Studio's session.
// The preflight is answered without the token (it carries no credentials and
// reveals nothing) so the real, token-bearing request can follow.
const CORS_ALLOW_ORIGIN_HEADER = "Access-Control-Allow-Origin";
const CORS_ALLOW_CREDENTIALS_HEADER = "Access-Control-Allow-Credentials";
const CORS_ALLOW_METHODS_HEADER = "Access-Control-Allow-Methods";
const CORS_ALLOW_HEADERS_HEADER = "Access-Control-Allow-Headers";
const CORS_REQUEST_HEADERS_HEADER = "Access-Control-Request-Headers";
const CORS_MAX_AGE_HEADER = "Access-Control-Max-Age";
export const PREVIEW_CORS_ALLOW_METHODS = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS";
export const PREVIEW_CORS_DEFAULT_ALLOW_HEADERS = "content-type, authorization, x-requested-with";
export const PREVIEW_CORS_MAX_AGE_SECONDS = "600";
export const PREVIEW_CORS_PREFLIGHT_STATUS = 204;

/**
 * Set the opaque-origin-aware CORS headers on a preview response. No-op when the
 * request carries no `Origin` (a same-origin top-level navigation needs none).
 * See the block comment above for why reflecting the Origin with credentials is
 * safe under the preview.route token gate.
 */
function setPreviewCorsHeaders(headers: Headers, req: Request): void {
  const origin = req.headers.get("origin");
  if (origin === null) return;
  headers.set(CORS_ALLOW_ORIGIN_HEADER, origin); // reflect verbatim, incl. the literal "null"
  headers.set(CORS_ALLOW_CREDENTIALS_HEADER, "true");
  headers.set(CORS_ALLOW_METHODS_HEADER, PREVIEW_CORS_ALLOW_METHODS);
  headers.set(
    CORS_ALLOW_HEADERS_HEADER,
    req.headers.get(CORS_REQUEST_HEADERS_HEADER) ?? PREVIEW_CORS_DEFAULT_ALLOW_HEADERS,
  );
  headers.set(CORS_MAX_AGE_HEADER, PREVIEW_CORS_MAX_AGE_SECONDS);
  headers.append("Vary", "Origin");
}

/**
 * Cookie-name prefix that marks a cookie as the PREVIEWED APP's own (§5 #12).
 *
 * Studio's own session cookie must never be forwarded to adversarial tenant code
 * on the shared host, yet the app's own session cookie MUST round-trip so its
 * server-side session persists. We can't tell the two apart on the request `Cookie`
 * header by value alone, so every app `Set-Cookie` name is namespaced with this
 * prefix on the way out (`rewritePreviewSetCookie`) and the request-side filter
 * (`filterAndDenamespacePreviewCookies`) forwards back ONLY the prefixed cookies,
 * denamespaced to the app's original name. An unprefixed cookie (Studio's, or any
 * client-JS-set cookie) is dropped. Wire-visible, so it is pinned by a test.
 */
export const PREVIEW_COOKIE_NAME_PREFIX = "__sp_";

/**
 * Namespace a `Set-Cookie` `name=value` pair by prefixing ONLY the name with
 * `PREVIEW_COOKIE_NAME_PREFIX`. The value is preserved verbatim (never
 * URL-decoded), including any `=` inside it — only the first `=` separates the
 * name from the value.
 */
function namespaceSetCookieNameValue(nameValue: string): string {
  const eq = nameValue.indexOf("=");
  if (eq === -1) return `${PREVIEW_COOKIE_NAME_PREFIX}${nameValue}`;
  return `${PREVIEW_COOKIE_NAME_PREFIX}${nameValue.slice(0, eq)}${nameValue.slice(eq)}`;
}

/**
 * Rewrite an app `Set-Cookie` so it works for the opaque-origin preview:
 *  - name → `__sp_<name>` (PREVIEW_COOKIE_NAME_PREFIX), marking it as this app's
 *    own so the request-side filter forwards it (and only it) back, never Studio's.
 *    Namespacing a `__Host-`/`__Secure-`-named app cookie strips its special
 *    browser semantics — acceptable, since such a name already breaks under the
 *    Path rewrite below anyway.
 *  - `Path` → `prefixPath` (the preview's `/runtime/preview/<token>/` prefix), so
 *    the cookie is scoped to THIS preview and cannot collide with Studio's own
 *    cookies or another preview on the shared host. Added if the app set none.
 *  - `SameSite=None` + `Secure`, so the browser sends it on the now cross-origin
 *    credentialed fetch from the sandboxed (opaque-origin) document. An existing
 *    `SameSite` is replaced; both are added if absent.
 *  - the cookie VALUE, `HttpOnly`, and `Expires`/`Max-Age` are preserved verbatim.
 *    Any `Domain` the app set is STRIPPED (and we never inject one), so the cookie
 *    stays host-only: a tenant `Domain=` either mismatches the shared preview host
 *    (browser rejects the whole Set-Cookie) or over-widens scope past the token
 *    Path. Pure + TDD-tested (§5 #11).
 */
export function rewritePreviewSetCookie(setCookie: string, prefixPath: string): string {
  const parts = setCookie.split(";");
  const nameValue = namespaceSetCookieNameValue((parts[0] ?? "").trim());
  let sawPath = false;
  let sawSameSite = false;
  let sawSecure = false;
  const attrs: string[] = [];
  for (const raw of parts.slice(1)) {
    const attr = raw.trim();
    if (attr === "") continue;
    const eq = attr.indexOf("=");
    const key = (eq === -1 ? attr : attr.slice(0, eq)).trim().toLowerCase();
    if (key === "path") {
      attrs.push(`Path=${prefixPath}`);
      sawPath = true;
    } else if (key === "samesite") {
      attrs.push("SameSite=None");
      sawSameSite = true;
    } else if (key === "secure") {
      attrs.push("Secure");
      sawSecure = true;
    } else if (key === "domain") {
      // Drop any app-set Domain. The preview is served ONLY from the shared
      // preview host, so a tenant `Domain=` either mismatches that host (the
      // browser then rejects the whole Set-Cookie and auth silently breaks) or
      // widens scope past the token Path. Forcing host-only keeps the cookie
      // scoped to THIS preview — consistent with the `__sp_` + Path rewrite.
    } else {
      attrs.push(attr); // preserve HttpOnly, Expires, Max-Age, … verbatim
    }
  }
  if (!sawPath) attrs.push(`Path=${prefixPath}`);
  if (!sawSameSite) attrs.push("SameSite=None");
  if (!sawSecure) attrs.push("Secure");
  return [nameValue, ...attrs].join("; ");
}

/**
 * Filter a request `Cookie` header down to the previewed APP's own cookies and
 * restore their original names, so ONLY the app's cookies are forwarded back to
 * the tenant app (§5 #14, parse at the boundary). Studio's session cookie (and
 * any other unprefixed cookie the browser also attaches on the shared host) has
 * no `__sp_` prefix and is DROPPED here — it never reaches adversarial tenant
 * code. Each kept cookie has its `PREVIEW_COOKIE_NAME_PREFIX` stripped to recover
 * the name the app originally set. Returns null when nothing app-owned is present
 * (the caller then forwards no `Cookie` header at all). Value verbatim (only the
 * first `=` splits name from value; a value containing `=` is preserved). Pure.
 */
export function filterAndDenamespacePreviewCookies(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  const kept: string[] = [];
  // Split on `;` (the cookie-pair separator) with a small robust splitter rather
  // than a regex; cookie NAMES cannot contain `=`, so the first `=` is the
  // name/value boundary and everything after it is the value.
  for (const raw of cookieHeader.split(";")) {
    const pair = raw.trim();
    if (pair === "") continue;
    const eq = pair.indexOf("=");
    const name = (eq === -1 ? pair : pair.slice(0, eq)).trim();
    if (!name.startsWith(PREVIEW_COOKIE_NAME_PREFIX)) continue;
    const appName = name.slice(PREVIEW_COOKIE_NAME_PREFIX.length);
    if (appName === "") continue; // a bare `__sp_=…` carries no app name — ignore
    kept.push(eq === -1 ? appName : `${appName}=${pair.slice(eq + 1)}`);
  }
  return kept.length > 0 ? kept.join("; ") : null;
}

function normalizeMimeType(contentType: string | null): string {
  return (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

export interface RuntimePreviewGatewayDeps {
  serverStore: Pick<RuntimeServerStore, "getServer" | "getActiveAttachmentForServer">;
  tokenStore: RuntimeTokenStore;
  tunnelBroker?: Pick<RuntimeRunnerTunnelBroker, "enqueuePreview">;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

export function isRuntimePreviewPath(pathname: string): boolean {
  return pathname.startsWith(PREVIEW_PREFIX);
}

function parsePreviewPath(pathname: string): { token: string; path: string } | null {
  if (!isRuntimePreviewPath(pathname)) return null;
  const rest = pathname.slice(PREVIEW_PREFIX.length);
  const slash = rest.indexOf("/");
  const token = slash === -1 ? rest : rest.slice(0, slash);
  if (!token) return null;
  const path = slash === -1 ? "/" : rest.slice(slash);
  return { token: decodeURIComponent(token), path: path.startsWith("/") ? path : `/${path}` };
}

function previewHeaders(upstream: Response, token: string, req: Request): Headers {
  const headers = new Headers();
  for (const key of ["content-type", "cache-control", "etag", "last-modified"]) {
    const value = upstream.headers.get(key);
    if (value) headers.set(key, value);
  }
  // Sessions for real dynamic apps: rescope each cookie to THIS preview's path
  // prefix + SameSite=None; Secure so it survives the opaque-origin cross-origin
  // fetch and never collides with Studio / another preview on the shared host.
  const cookiePrefixPath = `${PREVIEW_PREFIX}${encodeURIComponent(token)}/`;
  for (const cookie of upstream.headers.getSetCookie?.() ?? []) {
    headers.append("set-cookie", rewritePreviewSetCookie(cookie, cookiePrefixPath));
  }
  const location = upstream.headers.get("location");
  if (location) headers.set("location", rewriteLocation(location, `${PREVIEW_PREFIX}${encodeURIComponent(token)}`));
  headers.set("X-Content-Type-Options", "nosniff");
  // The preview token rides in the URL path — keep it out of Referer on any
  // subresource/navigation the sandboxed app triggers.
  headers.set("Referrer-Policy", "no-referrer");
  const csp = sandboxCspFor(upstream.headers.get("content-type"), PREVIEW_DOCUMENT_CSP);
  if (csp) headers.set("Content-Security-Policy", csp);
  // Let the opaque-origin app read its own response (reflect Origin, incl. null).
  setPreviewCorsHeaders(headers, req);
  return headers;
}

/**
 * Re-wrap an upstream/tunnel Response with the hardened preview headers. For an
 * HTML document, buffer + re-anchor its internal URLs under the token prefix so
 * form POST / navigation / assets resolve back through the gateway (GET-only
 * rendering already worked). Non-HTML bodies stream through unchanged.
 */
async function securePreviewResponse(
  upstream: Response,
  token: string,
  appPath: string,
  req: Request,
): Promise<Response> {
  const headers = previewHeaders(upstream, token, req);
  const mime = normalizeMimeType(upstream.headers.get("content-type"));
  if (!PREVIEW_REWRITABLE_MIME_TYPES.has(mime)) {
    return new Response(upstream.body, { status: upstream.status, headers });
  }
  const original = await upstream.text();
  try {
    const anchor = `${PREVIEW_PREFIX}${encodeURIComponent(token)}`;
    const rewritten = rewritePreviewHtml(original, appPath, anchor);
    // The body bytes changed: a copied validator would let a conditional request
    // serve the pre-rewrite (root-anchored) body. Drop them; Response derives a
    // fresh Content-Length from the new body. All other hardening (CSP, cookies,
    // nosniff, Referrer-Policy, rewritten Location) is untouched.
    headers.delete("etag");
    headers.delete("last-modified");
    return new Response(rewritten, { status: upstream.status, headers });
  } catch (err) {
    // Never 500 a working app over a rewrite bug — serve the original bytes.
    console.warn(`[runtime-preview] HTML URL rewrite failed, streaming original body: ${String(err)}`);
    return new Response(original, { status: upstream.status, headers });
  }
}

export function createRuntimePreviewGatewayHandler(deps: RuntimePreviewGatewayDeps) {
  return async function handleRuntimePreview(req: Request): Promise<Response> {
    const url = new URL(req.url);

    // CORS preflight: answer cheaply BEFORE any token verification or runner
    // work (proxying OPTIONS to the app makes many frameworks 404/500 it). A
    // preflight carries no credentials and reveals nothing — even an invalid
    // token gets a 204 — and the browser will not send the real, token-bearing
    // request unless this succeeds. Gated only on the path shape the route
    // already matched. See setPreviewCorsHeaders for the token-gate rationale.
    if (req.method === "OPTIONS") {
      const headers = new Headers();
      setPreviewCorsHeaders(headers, req);
      return new Response(null, { status: PREVIEW_CORS_PREFLIGHT_STATUS, headers });
    }

    const parsed = parsePreviewPath(url.pathname);
    if (!parsed) return Response.json({ error: "Not Found" }, { status: 404 });

    const verified = await deps.tokenStore.verify({
      token: parsed.token,
      audience: "preview.route",
      sessionId: null,
    });
    if (!verified.ok) return Response.json({ error: "invalid token", reason: verified.reason }, { status: 401 });

    const server = await deps.serverStore.getServer(verified.serverId);
    if (!server || server.status !== "active" || !server.runner_url) {
      return Response.json({ error: "runtime unavailable" }, { status: 503 });
    }

    // App dev-server port is server-trusted (from the active attachment), never
    // browser-supplied. Absent → runner falls back to its configured origin.
    const attachment = await deps.serverStore.getActiveAttachmentForServer(verified.serverId);
    // Forward ONLY the previewed app's own (`__sp_`-namespaced) cookies back to
    // it, denamespaced. Studio's session cookie — which the browser also attaches
    // on this shared host — is dropped here and never reaches tenant code. Null
    // (nothing app-owned) → no Cookie header is forwarded at all.
    const forwardCookie = filterAndDenamespacePreviewCookies(req.headers.get("cookie")) ?? undefined;
    const result = await proxyRunnerPreview(
      req,
      {
        server: { id: server.id, runner_url: server.runner_url, runner_version: server.runner_version },
        token: parsed.token,
        path: parsed.path,
        search: url.search,
        port: attachment?.public_port ?? null,
        forwardCookie,
      },
      { tunnelBroker: deps.tunnelBroker, fetchImpl: deps.fetchImpl, timeoutMs: deps.timeoutMs },
    );
    if (!result.ok) return result.response;
    return securePreviewResponse(result.upstream, parsed.token, parsed.path, req);
  };
}
