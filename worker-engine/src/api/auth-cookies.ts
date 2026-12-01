const SECURE_SESSION_COOKIE_NAME = "__Host-somic_session";
const LOCAL_SESSION_COOKIE_NAME = "somic_session";
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const SESSION_COOKIE_NAMES = [SECURE_SESSION_COOKIE_NAME, LOCAL_SESSION_COOKIE_NAME] as const;

/** First proxy-reported request scheme, closed to the two HTTP schemes. */
export function forwardedHttpProtocol(req: Request): "http" | "https" | null {
  const value = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  return value === "http" || value === "https" ? value : null;
}

/** Request origin as reached by the browser when a trusted edge terminates TLS. */
export function requestHttpOrigin(req: Request): string {
  const url = new URL(req.url);
  const forwarded = forwardedHttpProtocol(req);
  if (forwarded) url.protocol = `${forwarded}:`;
  return url.origin;
}

export function isSecureCookieRequest(req: Request): boolean {
  const protocol = forwardedHttpProtocol(req) ?? new URL(req.url).protocol.replace(":", "");
  return protocol === "https";
}

export function buildSessionCookie(req: Request, sessionToken: string): string {
  const secure = isSecureCookieRequest(req);
  const name = secure ? SECURE_SESSION_COOKIE_NAME : LOCAL_SESSION_COOKIE_NAME;
  return `${name}=${sessionToken}; HttpOnly${secure ? "; Secure" : ""}; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}`;
}

export function buildSessionClearingCookies(req: Request): string[] {
  const localCookie = `${LOCAL_SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
  const secureCookie = `${SECURE_SESSION_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
  return isSecureCookieRequest(req)
    ? [secureCookie, `${LOCAL_SESSION_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`]
    : [localCookie];
}

/** Whether a handler has already explicitly rotated or cleared a session cookie. */
export function hasSessionCookieOutput(headers: Headers): boolean {
  const setCookies =
    headers.getSetCookie?.() ?? [headers.get("Set-Cookie")].filter((value): value is string => !!value);
  return setCookies.some((cookie) => SESSION_COOKIE_NAMES.some((name) => cookie.startsWith(`${name}=`)));
}

function requestCookies(req: Request): Map<string, string> {
  const values = new Map<string, string>();
  const cookies = req.headers.get("Cookie");
  if (!cookies) return values;
  for (const cookie of cookies.split(";")) {
    const [rawName, ...rawValue] = cookie.trim().split("=");
    if (!rawName || rawValue.length === 0) continue;
    values.set(rawName, rawValue.join("="));
  }
  return values;
}

/**
 * The `__Host-` cookie, or on plain HTTP the local one. On HTTPS the plain name is never read:
 * a same-site page (a published site on a subdomain) can plant it for the parent domain, while
 * a `__Host-` cookie can only come from this host.
 */
export function readHostCookie(req: Request, secureName: string, localName: string): string | null {
  const values = requestCookies(req);
  const secureValue = values.get(secureName);
  if (secureValue) return secureValue;
  return isSecureCookieRequest(req) ? null : (values.get(localName) ?? null);
}

export function extractSessionCookieToken(req: Request): string | null {
  return readHostCookie(req, SECURE_SESSION_COOKIE_NAME, LOCAL_SESSION_COOKIE_NAME);
}
