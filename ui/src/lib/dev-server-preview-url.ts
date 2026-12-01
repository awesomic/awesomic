/**
 * Preview iframe sandbox (§5 #12). The framed app is agent/user-authored code.
 * In the DigitalOcean gateway case the preview is proxied on Studio's OWN origin,
 * so `allow-same-origin` would let that code read Studio's /api with the session
 * cookie and reach `window.parent`. We deliberately OMIT `allow-same-origin`: the
 * app runs in an opaque origin and cannot touch Studio's cookies or DOM. Keep
 * `allow-scripts` (the app must run). Nothing reads the iframe's
 * `contentWindow`/postMessage, so the opaque origin costs no functionality. The
 * gateway response additionally carries a `Content-Security-Policy: sandbox`
 * header from the backend as defense in depth. (#13)
 */
export const PREVIEW_IFRAME_SANDBOX = "allow-scripts allow-forms allow-popups allow-modals allow-downloads";

export interface DevServerPreviewUrlResult {
  url: string;
  error: string | null;
}

export interface DevServerPreviewUrlOptions {
  browserHostname?: string | null;
  publicUrl?: string | null;
}

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
const RUNTIME_PREVIEW_PREFIX = "/runtime/preview/";

export function getDefaultDevServerPreviewUrl(baseUrl: string, options: DevServerPreviewUrlOptions = {}): string {
  const publicUrl = parseHttpUrl(options.publicUrl);
  if (publicUrl) return publicUrl.toString();

  try {
    const base = new URL(baseUrl);
    const browserHostname = options.browserHostname?.trim();
    if (!browserHostname || LOOPBACK_HOSTNAMES.has(browserHostname) || !LOOPBACK_HOSTNAMES.has(base.hostname)) {
      return baseUrl;
    }
    base.hostname = browserHostname;
    return base.toString();
  } catch {
    return baseUrl;
  }
}

export function resolveDevServerPreviewUrl(
  baseUrl: string,
  rawInput: string,
  options: DevServerPreviewUrlOptions = {},
): DevServerPreviewUrlResult {
  const trimmed = rawInput.trim();
  if (!trimmed) return { url: getBlankDevServerPreviewUrl(baseUrl, options), error: null };

  try {
    const base = new URL(baseUrl);
    const candidate = buildCandidateUrl(base, trimmed);
    const publicUrl = parseHttpUrl(options.publicUrl);

    if (candidate.protocol !== "http:" && candidate.protocol !== "https:") {
      return { url: baseUrl, error: "Preview URL must use http or https." };
    }
    const resolvedUrl = resolveAllowedPreviewUrl(base, candidate, {
      browserHostname: options.browserHostname,
      publicUrl,
    });
    if (!resolvedUrl) {
      return { url: baseUrl, error: "Preview URL must stay on the running app host or Studio hostname." };
    }
    return { url: resolvedUrl.toString(), error: null };
  } catch {
    return { url: baseUrl, error: "Enter a valid path or same-app URL." };
  }
}

function getBlankDevServerPreviewUrl(baseUrl: string, options: DevServerPreviewUrlOptions): string {
  try {
    const base = new URL(baseUrl);
    if (options.publicUrl && runtimePreviewRoute(base)) return baseUrl;
  } catch {
    return baseUrl;
  }
  return getDefaultDevServerPreviewUrl(baseUrl, options);
}

function buildCandidateUrl(base: URL, input: string): URL {
  if (input.startsWith("/") || input.startsWith("?") || input.startsWith("#")) {
    return buildRuntimePreviewCandidate(base, input) ?? new URL(input, base);
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(input)) {
    return new URL(input);
  }
  return buildRuntimePreviewCandidate(base, `/${input}`) ?? new URL(`/${input}`, base);
}

function resolveAllowedPreviewUrl(
  base: URL,
  candidate: URL,
  options: { browserHostname?: string | null | undefined; publicUrl?: URL | null },
): URL | null {
  const runtimeRoute = runtimePreviewRoute(base);
  if (candidate.origin === base.origin) {
    if (!runtimeRoute || isSameRuntimePreviewRoute(candidate, runtimeRoute)) return candidate;
    return null;
  }

  if (options.publicUrl && candidate.origin === options.publicUrl.origin) {
    return buildRuntimePreviewCandidate(base, `${candidate.pathname}${candidate.search}${candidate.hash}`) ?? candidate;
  }

  const browserHostname = options.browserHostname;
  const normalizedBrowserHostname = browserHostname?.trim();
  if (!normalizedBrowserHostname || LOOPBACK_HOSTNAMES.has(normalizedBrowserHostname)) return null;
  if (!LOOPBACK_HOSTNAMES.has(base.hostname)) return null;
  const isBrowserLoopbackProxy =
    candidate.protocol === base.protocol &&
    candidate.port === base.port &&
    candidate.hostname === normalizedBrowserHostname;
  return isBrowserLoopbackProxy ? candidate : null;
}

function parseHttpUrl(rawUrl: string | null | undefined): URL | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function buildRuntimePreviewCandidate(base: URL, appReference: string): URL | null {
  const runtimeRoute = runtimePreviewRoute(base);
  if (!runtimeRoute) return null;

  if (appReference.startsWith("?") || appReference.startsWith("#")) {
    return new URL(appReference, base);
  }

  const appUrl = new URL(appReference, "http://app.local");
  const next = new URL(base.toString());
  next.pathname = `${runtimeRoute.prefix}${appUrl.pathname}`;
  next.search = appUrl.search;
  next.hash = appUrl.hash;
  return next;
}

function runtimePreviewRoute(base: URL): { prefix: string } | null {
  if (!base.pathname.startsWith(RUNTIME_PREVIEW_PREFIX)) return null;
  const rest = base.pathname.slice(RUNTIME_PREVIEW_PREFIX.length);
  const token = rest.split("/")[0];
  if (!token) return null;
  return { prefix: `${RUNTIME_PREVIEW_PREFIX}${token}` };
}

function isSameRuntimePreviewRoute(candidate: URL, runtimeRoute: { prefix: string }): boolean {
  return candidate.pathname === runtimeRoute.prefix || candidate.pathname.startsWith(`${runtimeRoute.prefix}/`);
}
