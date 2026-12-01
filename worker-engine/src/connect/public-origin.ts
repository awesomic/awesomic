const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Resolve the single public issuer origin; never silently fall back in production. */
export function getPublicOrigin(): string {
  const value = process.env.PUBLIC_APP_URL?.trim();
  if (!value) throw new Error("PUBLIC_APP_URL is required for connect OAuth");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("PUBLIC_APP_URL must be an absolute URL");
  }
  if (
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)))
  ) {
    throw new Error("PUBLIC_APP_URL must be an HTTPS origin or loopback HTTP origin");
  }
  return url.origin;
}
