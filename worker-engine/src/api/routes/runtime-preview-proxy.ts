/**
 * Shared runner preview-proxy core: relays one browser request to the app
 * dev-server behind a runtime runner (outbound tunnel or direct URL), with the
 * body cap, timeout, safe-header filtering, and runner-version guard applied
 * identically for every consumer. Consumers own response-header hardening —
 * the token gateway (runtime-preview.ts) forces an opaque-origin CSP sandbox,
 * while host-based site serving (site-app-proxy.ts) mirrors static-site
 * headers — so this module returns the raw upstream Response.
 */

import { runnerSupportsFullPreview } from "@/runtime/runner-bootstrap.ts";
import { type RuntimeRunnerTunnelBroker, serverIdFromRunnerTunnelUrl } from "@/runtime/runner-tunnel.ts";
import {
  RUNTIME_PREVIEW_MAX_REQUEST_BODY_BYTES,
  RUNTIME_PREVIEW_PORT_HEADER,
  RUNTIME_PREVIEW_SAFE_REQUEST_HEADERS,
} from "@/runtime/runtime-wire.ts";

export const DEFAULT_PREVIEW_UPSTREAM_TIMEOUT_MS = 20_000;

export interface RunnerPreviewProxyDeps {
  tunnelBroker?: Pick<RuntimeRunnerTunnelBroker, "enqueuePreview">;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

export interface RunnerPreviewTargetServer {
  id: string;
  runner_url: string;
  runner_version: string | null;
}

export type RunnerPreviewProxyResult = { ok: true; upstream: Response } | { ok: false; response: Response };

function runnerPreviewUrl(runnerUrl: string, path: string, search: string): string {
  return `${runnerUrl.replace(/\/+$/, "")}/preview${path}${search}`;
}

/** Only the safe browser→app request headers (never cookie/authorization/host). */
function forwardedRequestHeaders(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of RUNTIME_PREVIEW_SAFE_REQUEST_HEADERS) {
    const value = req.headers.get(name);
    if (value) out[name] = value;
  }
  return out;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "0.0.0.0"]);

/**
 * Re-anchor an app-issued SELF redirect under `anchor` so the browser stays on
 * the proxied origin and never learns the loopback origin — WITHOUT hijacking
 * genuinely external redirects (OAuth, Stripe, a CDN), which must pass through
 * untouched. So: a loopback-absolute Location or a root-relative path is
 * rewritten; any other absolute host, a protocol-relative `//host/...`, and
 * document-relative paths pass through unchanged. The token gateway anchors at
 * `/runtime/preview/<token>`; host-based serving anchors at the domain root
 * (empty anchor), where the rewrite is the identity for root-relative paths.
 */
export function rewriteLocation(location: string, anchor: string): string {
  if (location.startsWith("//")) return location; // protocol-relative → external
  try {
    const u = new URL(location);
    if (LOOPBACK_HOSTS.has(u.hostname)) return `${anchor}${u.pathname}${u.search}${u.hash}`;
    return location; // real external host → do not hijack
  } catch {
    if (location.startsWith("/")) return `${anchor}${location}`;
    return location; // document-relative
  }
}

/**
 * Relay `req` to the app behind `server`'s runner. The dev-server `port` is
 * server-trusted (from the active attachment), never browser-supplied; absent →
 * the runner falls back to its configured origin. `token` is a `preview.route`
 * scoped token the runner verifies and then strips before forwarding.
 */
export async function proxyRunnerPreview(
  req: Request,
  args: {
    server: RunnerPreviewTargetServer;
    token: string;
    path: string;
    search: string;
    port: number | null;
    /**
     * Cookie header to forward to the tenant app, already curated by the caller.
     * The token gateway (runtime-preview.ts) passes ONLY the previewed app's own
     * cookies here, denamespaced (Studio's dropped upstream); site-app-proxy.ts
     * never passes it (it stays cookie-stripping). Absent → no Cookie is
     * forwarded. NOT sourced from the safe-header allowlist, so it never carries
     * whatever raw browser cookie the request happened to arrive with.
     */
    forwardCookie?: string;
  },
  deps: RunnerPreviewProxyDeps = {},
): Promise<RunnerPreviewProxyResult> {
  const fetcher = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_PREVIEW_UPSTREAM_TIMEOUT_MS;
  const { server, token, path, search, port, forwardCookie } = args;

  const isReadOnly = req.method === "GET" || req.method === "HEAD";
  // A pre-v3 runner silently downgrades a POST/PUT to a bodyless GET — refuse
  // rather than corrupt the request (there is no live fleet pre-v3; this is
  // defense-in-depth for a stale runner).
  if (!isReadOnly && !runnerSupportsFullPreview(server.runner_version)) {
    return {
      ok: false,
      response: Response.json({ error: "server runtime outdated", code: "RUNTIME_OUTDATED" }, { status: 501 }),
    };
  }

  // Buffer + cap the request body (the tunnel path base64-relays it; the direct
  // path re-sends it). Oversized → 413 instead of a silent OOM/truncation.
  let body: ArrayBuffer | null = null;
  if (!isReadOnly) {
    body = await req.arrayBuffer();
    if (body.byteLength > RUNTIME_PREVIEW_MAX_REQUEST_BODY_BYTES) {
      return { ok: false, response: Response.json({ error: "preview request body too large" }, { status: 413 }) };
    }
  }

  const forwardedHeaders = forwardedRequestHeaders(req);
  // The caller-curated app cookie is injected as its OWN header, deliberately
  // outside forwardedRequestHeaders / RUNTIME_PREVIEW_SAFE_REQUEST_HEADERS so
  // the shared safe-header allowlist stays cookie-free (Studio cookies can never
  // leak through it). Only what the gateway explicitly vouched for is sent.
  const cookieHeader: Record<string, string> = forwardCookie ? { cookie: forwardCookie } : {};

  const tunnelServerId = serverIdFromRunnerTunnelUrl(server.runner_url);
  if (tunnelServerId) {
    // Route STRICTLY by the caller-authenticated server id, never the id parsed
    // out of the stored runner_url. Even though the heartbeat now rejects a
    // mismatched tunnel id (runtime-runner.ts), refuse to serve if the stored
    // url somehow names another server — a poisoned runner_url must never cross
    // tenants.
    if (tunnelServerId !== server.id) {
      return { ok: false, response: Response.json({ error: "runtime unavailable" }, { status: 503 }) };
    }
    if (!deps.tunnelBroker) {
      return { ok: false, response: Response.json({ error: "runtime tunnel unavailable" }, { status: 503 }) };
    }
    const tunnelResponse = await deps.tunnelBroker.enqueuePreview(
      server.id,
      {
        method: req.method,
        path,
        search,
        token,
        port,
        headers: { ...forwardedHeaders, ...cookieHeader },
        ...(body ? { bodyBase64: Buffer.from(body).toString("base64") } : {}),
      },
      timeoutMs,
    );
    return { ok: true, upstream: tunnelResponse };
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let upstream: Response;
  try {
    upstream = await fetcher(runnerPreviewUrl(server.runner_url, path, search), {
      method: req.method,
      headers: {
        // The runner verifies this preview.route token, then STRIPS it before
        // forwarding to the tenant app (runner-daemon.ts).
        authorization: `Bearer ${token}`,
        ...forwardedHeaders,
        ...cookieHeader,
        ...(port !== null ? { [RUNTIME_PREVIEW_PORT_HEADER]: String(port) } : {}),
      },
      ...(body ? { body } : {}),
      redirect: "manual",
      signal: ac.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      return { ok: false, response: Response.json({ error: "runtime preview timed out" }, { status: 504 }) };
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
  return { ok: true, upstream };
}
