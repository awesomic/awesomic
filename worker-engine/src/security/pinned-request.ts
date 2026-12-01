import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { checkServerIdentity } from "node:tls";
import { isReservedIp } from "./egress-policy.ts";

/**
 * The one SSRF primitive behind every outbound request Studio makes to a
 * person-supplied host: resolve the name, refuse it when any answer is a
 * reserved address, then send the request to that one address while the
 * original hostname stays the HTTP Host and the TLS identity, with redirects
 * failing closed. The MCP probe pins once per endpoint on top of this; the
 * OAuth fetch pins every request, because discovery legitimately spans origins.
 */

export interface PinnedAddress {
  address: string;
  family: number;
}

export type PinnedLookup = typeof dnsLookup;

export type PinnedResolution =
  | { kind: "pinned"; pinned: PinnedAddress }
  /** The name does not resolve at all: unreachable, not private. */
  | { kind: "no_answer" }
  /** At least one answer is a loopback, private, link-local or otherwise reserved address. */
  | { kind: "reserved" };

/** The bare hostname of a URL, IPv6 brackets removed. */
export function pinnedHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

/**
 * Resolve `hostname` to the address every request will be sent to. A literal IP
 * is used as is (the egress policy has already refused reserved literals). The
 * lookup is abandoned when `signal` fires.
 */
export async function resolvePinnedAddress(
  hostname: string,
  options: { lookup?: PinnedLookup; signal?: AbortSignal } = {},
): Promise<PinnedResolution> {
  const literal = isIP(hostname);
  const addresses: PinnedAddress[] = literal
    ? [{ address: hostname, family: literal }]
    : await withAbort((options.lookup ?? dnsLookup)(hostname, { all: true }), options.signal);
  const pinned = addresses[0];
  if (!pinned) return { kind: "no_answer" };
  if (addresses.some(({ address }) => isReservedIp(address))) return { kind: "reserved" };
  return { kind: "pinned", pinned };
}

async function withAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw signal.reason;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * The request as it must leave the process: URL rewritten to the pinned address,
 * `Host` set to the original authority, TLS name and certificate check bound to
 * the original hostname, no redirects, no credentials, no proxy, no keep-alive.
 */
export function pinnedRequest(
  requestUrl: URL,
  pinned: PinnedAddress,
  init: RequestInit | undefined,
  signal: AbortSignal | undefined,
): { url: URL; init: RequestInit } {
  const hostname = pinnedHostname(requestUrl);
  const url = new URL(requestUrl);
  url.hostname = pinned.family === 6 ? `[${pinned.address}]` : pinned.address;
  if (pinnedHostname(url) !== pinned.address) throw new Error("pinned address was invalid");
  const headers = new Headers(init?.headers);
  headers.set("Host", requestUrl.host);
  return {
    url,
    init: {
      ...init,
      ...(signal ? { signal } : {}),
      headers,
      redirect: "error",
      credentials: "omit",
      proxy: "",
      keepalive: false,
      tls: {
        rejectUnauthorized: true,
        // The socket goes to the pinned IP, so name the site explicitly: shared
        // front doors such as Cloudflare refuse a handshake without it. Bun 1.4.0
        // derived the name from the Host header; the production image's 1.4.4 does not.
        ...(isIP(hostname) ? {} : { serverName: hostname }),
        checkServerIdentity: (_host: string, certificate: Parameters<typeof checkServerIdentity>[1]) =>
          checkServerIdentity(hostname, certificate),
      },
    } as RequestInit,
  };
}

/** `redirect: "error"` covers the fetch layer; a 3xx that still comes back is refused the same way. */
export function isRedirectResponse(response: Response): boolean {
  return response.status >= 300 && response.status < 400;
}
