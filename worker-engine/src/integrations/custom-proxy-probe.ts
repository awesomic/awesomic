import dns from "node:dns";
import tls from "node:tls";
import { isReservedIp } from "@/security/egress-policy.ts";

export type CustomProxyProbeResult = "ok" | "unreachable" | "rejected" | "reserved_address";

export interface CustomProxyProbeInput {
  baseUrl: string;
  hostname: string;
  token: string;
}

/** The slice of `tls.TLSSocket` the probe drives; tests inject a fake. */
export interface CustomProxyProbeSocket {
  write(data: string): unknown;
  destroy(): unknown;
  setTimeout(ms: number, callback: () => void): unknown;
  on(event: "secureConnect" | "data" | "error" | "close", listener: (arg: Buffer | Error) => void): unknown;
}

export interface CustomProxyProbeDeps {
  lookup: (hostname: string, options: { all: true }) => Promise<ReadonlyArray<{ address: string }>>;
  connect: (options: { host: string; port: number; servername: string }) => CustomProxyProbeSocket;
}

const PROBE_TIMEOUT_MS = 5_000;
const MAX_STATUS_LINE_BYTES = 1024;

/**
 * Connect-time reachability check for a custom proxy (D3). The hostname is
 * resolved once; if any address is reserved the probe refuses so the worker
 * never calls into internal or metadata ranges. The socket is then pinned to
 * exactly one validated address so a DNS rebind between check and connect
 * cannot redirect the bearer token.
 *
 * Pinning uses `tls.connect({ host: <validated ip>, servername: <hostname> })`
 * and a hand-written HTTP/1.1 GET rather than `https.request({ lookup })`:
 * Bun 1.3.9 honours the `lookup` option only by rewriting the URL to the IP,
 * which validates the certificate against the IP instead of `servername`, and
 * on failure it retries against the un-pinned hostname. `tls.connect` keeps SNI
 * and certificate validation on the real hostname (verified: a mismatched
 * servername fails with ERR_TLS_CERT_ALTNAME_INVALID).
 *
 * Only the status line is inspected: 401/403 mean the token was refused, every
 * other status (404 and 3xx included) is accepted because the proxy root is not
 * required to serve anything. Redirects are never followed, the body is never
 * read, and the URL is never logged alongside the token.
 */
export type CustomProxyLookup = (
  hostname: string,
  options: { all: true },
) => Promise<ReadonlyArray<{ address: string }>>;

export type CustomProxyAddressResolution =
  | { ok: true; addresses: string[] }
  | { ok: false; reason: "unreachable" | "reserved_address" };

/**
 * The one address policy for a proxy hostname: resolve it now and refuse the
 * turn or the probe when any answer is a private, loopback, link-local, or
 * metadata address. Run at connect time by the probe and again on EVERY turn
 * by the runtime.
 *
 * This is cheap and catches the ordinary case — a hostname that simply points
 * at an internal address — but on its own it cannot close the rebind race: the
 * CLI resolves the name again when it sends the request, and the answer can
 * change in between. TLS is what makes that race harmless. The base URL keeps
 * the hostname, so the CLI validates the certificate against it, a handshake
 * with an internal address fails, and the bearer token — written only after the
 * handshake succeeds — is never sent.
 */
export async function resolveCustomProxyAddresses(
  hostname: string,
  lookup: CustomProxyLookup = dns.promises.lookup,
): Promise<CustomProxyAddressResolution> {
  let addresses: ReadonlyArray<{ address: string }>;
  try {
    addresses = await lookup(hostname, { all: true });
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (addresses.length === 0) return { ok: false, reason: "unreachable" };
  if (addresses.some((entry) => isReservedIp(entry.address))) return { ok: false, reason: "reserved_address" };
  return { ok: true, addresses: addresses.map((entry) => entry.address) };
}

export async function probeCustomProxy(
  input: CustomProxyProbeInput,
  deps: CustomProxyProbeDeps = { lookup: dns.promises.lookup, connect: (options) => tls.connect(options) },
): Promise<CustomProxyProbeResult> {
  const resolved = await resolveCustomProxyAddresses(input.hostname, deps.lookup);
  if (!resolved.ok) return resolved.reason;
  const pinned = { address: resolved.addresses[0] as string };

  const url = new URL(input.baseUrl);
  const port = url.port ? Number(url.port) : 443;
  const request =
    `GET ${url.pathname} HTTP/1.1\r\n` +
    `Host: ${url.host}\r\n` +
    `Authorization: Bearer ${input.token}\r\n` +
    "Connection: close\r\n\r\n";

  return new Promise((resolve) => {
    let socket: CustomProxyProbeSocket;
    try {
      socket = deps.connect({ host: pinned.address, port, servername: input.hostname });
    } catch {
      resolve("unreachable");
      return;
    }
    let settled = false;
    let head = "";
    const finish = (result: CustomProxyProbeResult) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => finish("unreachable"));
    socket.on("error", () => finish("unreachable"));
    socket.on("close", () => finish("unreachable"));
    socket.on("secureConnect", () => socket.write(request));
    socket.on("data", (chunk) => {
      head += chunk.toString("latin1");
      const lineEnd = head.indexOf("\r\n");
      if (lineEnd === -1) {
        if (head.length > MAX_STATUS_LINE_BYTES) finish("unreachable");
        return;
      }
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(head.slice(0, lineEnd));
      if (!status) return finish("unreachable");
      finish(status[1] === "401" || status[1] === "403" ? "rejected" : "ok");
    });
  });
}
