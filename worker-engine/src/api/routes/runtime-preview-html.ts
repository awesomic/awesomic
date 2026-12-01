/**
 * Pure HTML URL rewriter for the runtime preview token gateway.
 *
 * The gateway (runtime-preview.ts) serves a running dev-server app under a PATH
 * PREFIX (`/runtime/preview/<token>/…`), but the app renders its own internal
 * URLs (form actions, links, asset refs) as if it were mounted at ROOT. Under
 * the gateway those resolve in the BROWSER against the prefixed document URL, so
 * a root-absolute `/x` drops the whole prefix and a parent-climbing `../../x`
 * eats the `<token>` segment — the request then misses the gateway route and
 * 401s (GET rendering works; form POST / navigation breaks). The preview CSP is
 * `base-uri 'none'`, which forbids the usual `<base>` fix, so we re-anchor the
 * URLs server-side instead.
 *
 * Strategy: resolve each URL-bearing attribute against the app request path as
 * if the app were mounted at `/` (the resolution the browser WOULD do at the
 * app's real, un-prefixed path), then prepend the token prefix. One algorithm
 * fixes root-absolute, document-relative, and parent-climbing forms; `..` past
 * root clamps at `/` via standard URL semantics.
 *
 * This is a targeted string rewriter, not a full HTML parser — the standard
 * shape for reverse-proxy HTML rewriters. Known limitations (acceptable for the
 * dev-server preview): script/style CONTENT is excluded, but a URL-attribute
 * pattern that appears inside another attribute's quoted text, or a `,` inside a
 * srcset URL, may be mis-handled; unquoted attribute values are skipped; and
 * JS-CONSTRUCTED URLs (client-side `fetch('/api')`, `location.href = …`) cannot
 * be seen here at all — those are addressed by agent guidance, not this pass.
 */

// The URL-bearing HTML attributes re-anchored under the token prefix. `srcset`
// (comma list) and the `<meta http-equiv="refresh">` `content` url= target are
// handled separately below. Named contract (§5 #12): pinned by a test.
export const PREVIEW_URL_ATTRIBUTES = ["href", "src", "action", "formaction", "poster"] as const;

// A value carries a URI scheme (`http:`, `mailto:`, `tel:`, `data:`, `blob:`,
// `javascript:`, …) when a scheme name precedes the first `:`. Such values are
// external navigations or non-path schemes and must pass through untouched.
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

// One URL-bearing attribute in a start tag: a leading whitespace char (so a
// compound token like `data-href` / `xlink:href` — preceded by `-` / `:` — is
// NOT matched), the attribute name, `=`, then a single- or double-quoted value.
// Unquoted values are intentionally not matched (documented skip).
const ATTR_RE = new RegExp(`(\\s(?:${PREVIEW_URL_ATTRIBUTES.join("|")})\\s*=\\s*)(?:"([^"]*)"|'([^']*)')`, "gi");

// The `srcset` attribute value (a comma-separated candidate list).
const SRCSET_RE = /(\ssrcset\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi;

// A single start tag for a raw-text element whose CONTENT must not be rewritten
// (only its opening-tag attributes are). Backreference \2 keeps open/close paired.
const RAW_TEXT_ELEMENT_RE = /(<(script|style)\b[^>]*>)([\s\S]*?)(<\/\2\s*>)/gi;

// A `<meta …>` start tag (attribute order varies, so it is inspected per tag).
const META_TAG_RE = /<meta\b[^>]*>/gi;

/**
 * Re-anchor ONE root-absolute path value under `anchor`. Single source of truth
 * for the re-anchor predicate — this exact function is used server-side (below)
 * AND embedded verbatim into the in-browser client shim (`previewClientShim`
 * ships its `.toString()`), so the server rewrite and the client shim cannot
 * drift (§5 #12).
 *
 * Only a ROOT-ABSOLUTE path (`/…`) that is NOT protocol-relative (`//…`) and NOT
 * already under the anchor is re-anchored. Everything else — relative, fragment-
 * only (`#…`), scheme URLs (`http:`/`mailto:`/…, which never start with `/`),
 * protocol-relative, empty, and already-anchored — passes through untouched.
 *
 * MUST stay self-contained: it may reference only browser-and-server globals
 * (`URL`) so its serialized source runs standalone inside the sandboxed preview
 * document. No module-scope references, or `.toString()` would emit a dangling
 * identifier.
 */
export function reanchorRootAbsolute(value: string, anchor: string): string {
  if (typeof value !== "string") return value;
  if (value[0] !== "/") return value; // relative, fragment-only, scheme, or empty → resolves correctly already
  if (value[1] === "/") return value; // protocol-relative → external host
  if (value === anchor || value.startsWith(`${anchor}/`)) return value; // idempotent: already anchored
  try {
    // Normalize dot segments the way the browser would; the origin is a
    // throwaway, only pathname/search/hash are kept.
    const resolved = new URL(value, "http://preview.invalid");
    return `${anchor}${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return value;
  }
}

/**
 * Resolve one attribute URL value under `anchor`. Root-absolute, document-
 * relative, and parent-climbing values are re-anchored; schemes, protocol-
 * relative, fragment-only, empty, and already-anchored values pass through.
 */
function resolveUnderAnchor(rawValue: string, appPath: string, anchor: string): string {
  const value = rawValue.trim();
  if (value === "") return rawValue; // empty → submit/navigate to current (already-prefixed) document
  if (value.startsWith("#")) return rawValue; // fragment-only, same document
  if (SCHEME_RE.test(value)) return rawValue; // http:, mailto:, tel:, data:, blob:, javascript:, …
  if (value.startsWith("/")) {
    // Root-absolute or protocol-relative: the shared predicate owns this case
    // (incl. `//` external hosts and idempotency). Preserve the untrimmed input
    // when it passes through unchanged.
    const reanchored = reanchorRootAbsolute(value, anchor);
    return reanchored === value ? rawValue : reanchored;
  }
  try {
    // Document-relative / parent-climbing: resolve as the browser would at the
    // app's real (un-prefixed) path, then prepend the anchor. The origin is a
    // throwaway; only pathname/search/hash are kept.
    const resolved = new URL(value, `http://preview.invalid${appPath}`);
    return `${anchor}${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    // Malformed value the browser could not resolve either — leave it verbatim
    // rather than dropping the attribute. (Parsing untrusted tenant HTML.)
    return rawValue;
  }
}

/** Re-anchor every URL in a comma-separated `srcset` value, preserving descriptors. */
function rewriteSrcset(value: string, appPath: string, anchor: string): string {
  return value
    .split(",")
    .map((candidate) => {
      const trimmed = candidate.trim();
      if (trimmed === "") return candidate;
      const spaceIdx = trimmed.search(/\s/);
      const url = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
      const descriptor = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx); // includes its leading whitespace
      return `${resolveUnderAnchor(url, appPath, anchor)}${descriptor}`;
    })
    .join(", ");
}

/** Read one attribute value out of a single start tag (quoted or unquoted). */
function readTagAttribute(tag: string, name: string): string | null {
  const re = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = tag.match(re);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? "";
}

/** Re-anchor the `url=` target inside a `<meta http-equiv="refresh">` content value. */
function rewriteMetaRefreshContent(content: string, appPath: string, anchor: string): string {
  return content.replace(/(\burl\s*=\s*)(.+)$/i, (_m, prefix: string, target: string) => {
    return `${prefix}${resolveUnderAnchor(target.trim(), appPath, anchor)}`;
  });
}

/** Apply every attribute/srcset/meta rewrite to a region of normal markup. */
function rewriteMarkupRegion(region: string, appPath: string, anchor: string): string {
  let out = region.replace(ATTR_RE, (_m, prefix: string, dq?: string, sq?: string) => {
    const quote = dq !== undefined ? '"' : "'";
    const value = dq !== undefined ? dq : (sq ?? "");
    return `${prefix}${quote}${resolveUnderAnchor(value, appPath, anchor)}${quote}`;
  });
  out = out.replace(SRCSET_RE, (_m, prefix: string, dq?: string, sq?: string) => {
    const quote = dq !== undefined ? '"' : "'";
    const value = dq !== undefined ? dq : (sq ?? "");
    return `${prefix}${quote}${rewriteSrcset(value, appPath, anchor)}${quote}`;
  });
  out = out.replace(META_TAG_RE, (tag) => {
    const httpEquiv = readTagAttribute(tag, "http-equiv");
    if (!httpEquiv || httpEquiv.trim().toLowerCase() !== "refresh") return tag;
    return tag.replace(/(\scontent\s*=\s*)(?:"([^"]*)"|'([^']*)')/i, (_m, prefix: string, dq?: string, sq?: string) => {
      const quote = dq !== undefined ? '"' : "'";
      const value = dq !== undefined ? dq : (sq ?? "");
      return `${prefix}${quote}${rewriteMetaRefreshContent(value, appPath, anchor)}${quote}`;
    });
  });
  return out;
}

// Idempotency marker attribute on the injected shim <script>. Named contract
// (§5 #12): `injectPreviewShim` checks for it to avoid double-injection, and the
// gateway/tests grep it to assert exactly one shim was added.
export const PREVIEW_SHIM_MARKER = "data-somic-preview-shim";
// The `window` guard the shim sets so a double-injected (or twice-loaded) shim
// is a runtime no-op. Named contract shared by the shim and its tests.
export const PREVIEW_SHIM_FLAG = "__somicPreviewShimmed";

// Insertion anchors, most-preferred first. The shim must run BEFORE the app's
// own scripts, so we inject right after the opening <head> (best), then <html>,
// then <body>, then <!doctype>. A bare fragment with none of these is a sub-
// resource, not the top navigation document that loads the app's scripts, so it
// is intentionally left un-shimmed (also keeps the attribute-only rewrite tests
// exact). Every REAL app document carries at least one of these tags, so the
// "document start" fallback would only ever apply to fragments.
const SHIM_INSERTION_TAGS = [/<head\b[^>]*>/i, /<html\b[^>]*>/i, /<body\b[^>]*>/i, /<!doctype[^>]*>/i] as const;

/**
 * Build the inline client bootstrap shim that re-anchors JS-CONSTRUCTED URLs
 * under the token prefix. Server-side attribute rewriting cannot see URLs built
 * at runtime (`fetch('/api/x')`, `xhr.open`, SPA `history.pushState`), which
 * otherwise resolve against the document origin and DROP the prefix — hitting
 * Studio's own origin instead of the app. This shim monkey-patches those APIs
 * so root-absolute same-origin URLs keep the prefix.
 *
 * The preview CSP has NO `script-src`, so an INLINE `<script>` is allowed; the
 * CSP's `base-uri 'none'` forbids the simpler `<base>` fix. Every patch is
 * wrapped in try/catch and guarded by `PREVIEW_SHIM_FLAG` so it never throws and
 * is idempotent.
 *
 * @param anchor Token prefix WITHOUT trailing slash, e.g. `/runtime/preview/<encoded-token>`.
 */
export function previewClientShim(anchor: string): string {
  // Embed the anchor as a JS string literal with `<` escaped so the value can
  // never terminate the <script> early (defense in depth — the token is
  // percent-encoded and cannot contain `<`).
  const anchorLiteral = JSON.stringify(anchor).replace(/</g, "\\u003c");
  // The re-anchor predicate is the SAME exported function used server-side, via
  // its own source — server and client cannot drift (§5 #12).
  const reanchorSource = reanchorRootAbsolute.toString();
  const body = [
    "(function(){try{",
    `if(window.${PREVIEW_SHIM_FLAG})return;`,
    `window.${PREVIEW_SHIM_FLAG}=true;`,
    `var ANCHOR=${anchorLiteral};`,
    `${reanchorSource};`,
    "function reanchor(v){return reanchorRootAbsolute(v,ANCHOR);}",
    // Same-origin absolute URL/Request → re-anchor via the shared path predicate.
    // Cross-origin (external API/OAuth/Stripe) is left alone.
    "function reanchorUrlObject(u){if(u&&u.origin===location.origin){",
    "var p=u.pathname+u.search+u.hash;var np=reanchor(p);",
    "if(np!==p)return new URL(np,location.origin);}return u;}",
    // fetch(input, init): string | URL | Request. When we re-anchor a same-origin
    // request under the prefix it becomes cross-origin (opaque sandbox origin →
    // Studio host), so cookies only ride when credentials:'include'. Force it iff
    // we re-anchored AND the app did not choose credentials explicitly.
    "try{var _fetch=window.fetch;if(typeof _fetch==='function'){",
    "window.fetch=function(input,init){var _re=false;try{",
    "if(typeof input==='string'){var _ni=reanchor(input);if(_ni!==input){input=_ni;_re=true;}}",
    "else if(typeof URL!=='undefined'&&input instanceof URL){var _no=reanchorUrlObject(input);if(_no!==input){input=_no;_re=true;}}",
    "else if(typeof Request!=='undefined'&&input instanceof Request){var ru=new URL(input.url);",
    "if(ru.origin===location.origin){var rp=ru.pathname+ru.search+ru.hash;var rnp=reanchor(rp);",
    "if(rnp!==rp){input=new Request(new URL(rnp,location.origin).href,input);_re=true;}}}",
    "if(_re){if(!init){init={credentials:'include'};}else if(init.credentials===undefined){init.credentials='include';}}",
    "}catch(e){}return _fetch.call(this,input,init);};}}catch(e){}",
    // XMLHttpRequest.prototype.open(method, url, ...). Re-anchored requests are
    // cross-origin under the opaque sandbox origin, so set withCredentials AFTER
    // open() (spec requires post-open) so cookie-auth XHR still sends its cookie.
    "try{if(typeof XMLHttpRequest!=='undefined'&&XMLHttpRequest.prototype){",
    "var _open=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(method,url){var _re=false;try{",
    "if(typeof url==='string'){var _nu=reanchor(url);if(_nu!==url){arguments[1]=_nu;_re=true;}}",
    "else if(typeof URL!=='undefined'&&url instanceof URL){var _no=reanchorUrlObject(url);if(_no!==url){arguments[1]=_no;_re=true;}}",
    "}catch(e){}var _ret=_open.apply(this,arguments);",
    "try{if(_re){this.withCredentials=true;}}catch(e){}return _ret;};}}catch(e){}",
    // history.pushState / replaceState(state, title, url) — keep SPA routing under the prefix.
    "try{['pushState','replaceState'].forEach(function(m){var _h=history[m];if(typeof _h!=='function')return;",
    "history[m]=function(state,title,url){try{",
    "if(typeof url==='string'){arguments[2]=reanchor(url);}",
    "else if(typeof URL!=='undefined'&&url instanceof URL){arguments[2]=reanchorUrlObject(url);}",
    "}catch(e){}return _h.apply(this,arguments);};});}catch(e){}",
    // location.assign / location.replace(url) — re-anchor programmatic navigation
    // so it stays under the prefix (each patch is independent; assigning onto the
    // exotic Location object can throw, so it is wrapped and fails open). NOTE: a
    // direct `location.href = '/x'` setter is NOT interceptable and remains a
    // residual — the durable fix is the per-app subdomain origin.
    "try{['assign','replace'].forEach(function(m){if(!location||typeof location[m]!=='function')return;",
    "var _ln=location[m].bind(location);location[m]=function(url){try{if(typeof url==='string'){url=reanchor(url);}",
    "else if(typeof URL!=='undefined'&&url instanceof URL){var _lo=reanchorUrlObject(url);if(_lo!==url){url=_lo.href;}}}catch(e){}return _ln(url);};});}catch(e){}",
    // navigator.sendBeacon(url, data).
    "try{if(navigator&&typeof navigator.sendBeacon==='function'){var _sb=navigator.sendBeacon.bind(navigator);",
    "navigator.sendBeacon=function(url,data){try{",
    "if(typeof url==='string'){url=reanchor(url);}",
    "else if(typeof URL!=='undefined'&&url instanceof URL){url=reanchorUrlObject(url);}",
    "}catch(e){}return _sb(url,data);};}}catch(e){}",
    // WebSocket / EventSource: only the root-absolute path form (new WebSocket('/ws'))
    // is re-anchored; an absolute ws://host/x carries a scheme so reanchor() skips it.
    "try{var _WS=window.WebSocket;if(typeof _WS==='function'){",
    "var WS=function(url,protocols){try{if(typeof url==='string'){url=reanchor(url);}}catch(e){}",
    "return protocols===undefined?new _WS(url):new _WS(url,protocols);};",
    "WS.prototype=_WS.prototype;",
    "try{WS.CONNECTING=_WS.CONNECTING;WS.OPEN=_WS.OPEN;WS.CLOSING=_WS.CLOSING;WS.CLOSED=_WS.CLOSED;}catch(e){}",
    "window.WebSocket=WS;}}catch(e){}",
    "try{var _ES=window.EventSource;if(typeof _ES==='function'){",
    "var ES=function(url,config){try{if(typeof url==='string'){url=reanchor(url);}}catch(e){}",
    "return config===undefined?new _ES(url):new _ES(url,config);};",
    "ES.prototype=_ES.prototype;",
    "try{ES.CONNECTING=_ES.CONNECTING;ES.OPEN=_ES.OPEN;ES.CLOSED=_ES.CLOSED;}catch(e){}",
    "window.EventSource=ES;}}catch(e){}",
    "}catch(e){}})();",
  ].join("");
  return `<script ${PREVIEW_SHIM_MARKER}>${body}</script>`;
}

/**
 * Inject the client shim once, right before the app's own scripts. Idempotent:
 * a document already carrying the shim marker is returned unchanged. Bare
 * fragments (no document tag) are left un-shimmed — see SHIM_INSERTION_TAGS.
 */
function injectPreviewShim(html: string, anchor: string): string {
  if (html.includes(PREVIEW_SHIM_MARKER)) return html;
  for (const re of SHIM_INSERTION_TAGS) {
    const m = re.exec(html);
    if (m) {
      const at = (m.index ?? 0) + m[0].length;
      return `${html.slice(0, at)}${previewClientShim(anchor)}${html.slice(at)}`;
    }
  }
  return html;
}

/**
 * Re-anchor URL-bearing attributes in `html` under the token prefix, then inject
 * the client bootstrap shim so JS-constructed URLs keep the prefix too.
 *
 * @param html    Upstream app HTML document body.
 * @param appPath Current app request path (the gateway's `parsed.path`, e.g. `/products/new`).
 * @param anchor  Token prefix WITHOUT trailing slash, e.g. `/runtime/preview/<encoded-token>`.
 */
export function rewritePreviewHtml(html: string, appPath: string, anchor: string): string {
  const base = appPath.startsWith("/") ? appPath : `/${appPath}`;
  // Rewrite everything EXCEPT the raw CONTENT of <script>/<style> (which is JS /
  // CSS, not markup, and must not be mangled). Their opening tags — e.g.
  // <script src> — are still rewritten.
  let result = "";
  let lastIndex = 0;
  for (const m of html.matchAll(RAW_TEXT_ELEMENT_RE)) {
    const openTag = m[1] ?? "";
    const rawContent = m[3] ?? "";
    const closeTag = m[4] ?? "";
    const start = m.index ?? 0;
    result += rewriteMarkupRegion(html.slice(lastIndex, start), base, anchor);
    result += rewriteMarkupRegion(openTag, base, anchor) + rawContent + closeTag;
    lastIndex = start + m[0].length;
  }
  result += rewriteMarkupRegion(html.slice(lastIndex), base, anchor);
  // Additive: the shim's own <script> is inserted AFTER attribute rewriting, so
  // its JS body is never passed through the attribute rewriter.
  return injectPreviewShim(result, anchor);
}
