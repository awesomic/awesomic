// worker-engine/src/sandbox/proxy/browse.ts
//
// Host RPC endpoint that runs `browse_url` on behalf of an in-sandbox agent.
// Product sandboxes have full public egress (direct Playwright works), but the
// broker remains the preferred path when configured: the sandbox POSTs here with
// its per-sandbox token, and the host fetches with SSRF guards in browse-core
// (`validateUrl`/`validateResolvedUrl`: https-only, deny private/reserved IPs
// after dual-stack DNS, re-check redirects). Artifacts ship back to the sandbox.
//
// SECURITY: the URL is fetched on the HOST, which can see internal networks — the
// SSRF guards are load-bearing and are the SAME ones the non-sandbox agent relies
// on. The sandbox-supplied save_dir is IGNORED for the actual write path (a host
// temp dir is used); only its presence toggles artifact production.
import { lookup as dnsLookup } from "node:dns/promises";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "playwright-core";
import {
  RUNTIME_TOKEN_PREFIX,
  type RuntimeTokenStore,
  type VerifyRuntimeTokenResult,
} from "@/runtime/runtime-token-store.ts";
import { RUNTIME_TOKEN_AUDIENCE_BROWSER_BROWSE, runtimeServerName } from "@/runtime/runtime-wire.ts";
import { isReservedIp } from "@/security/egress-policy.ts";
import { createLogger } from "@/shared/logger.ts";
import { type BrowseToolResult, type BrowseUrlInput, runBrowseUrl } from "../../tools/browser/browse-core.ts";
import { EGRESS_PROXY_HOST } from "../../tools/browser/egress-proxy.ts";
import { runCleanupWithDeadline } from "../../tools/browser/page-realm-deadline.ts";
import { launchHeadlessChromium } from "../../tools/playwright-launch.ts";
import { recordBroker5xx } from "../metrics.ts";
import { BROWSE_PROXY_PREFIX, runtimeProxySessionIdFromRequest } from "./handler.ts";
import { type ProxyRateLimiter, proxyRateLimiter, proxyRateLimitKey } from "./rate-limit.ts";
import type { RuntimeBrowseAuthority } from "./runtime-session-authority.ts";
import { isSandboxTokenRevoked, SANDBOX_TOKEN_AUDIENCE_BROWSER, validateSandboxTokenWithScope } from "./tokens.ts";

const log = createLogger("browse-proxy");
const BEARER_RE = /^Bearer\s+(.+)$/i;
const MAX_URL_LEN = 2048;
const MIN_VIEWPORT = 200;
const MAX_VIEWPORT = 4000;
/** Cap the total artifact payload shipped back to the sandbox (base64 inflates ~33%). */
const MAX_BROWSE_PAYLOAD_BYTES = 8 * 1024 * 1024;
/** Return a useful broker error before a public Cloudflare tunnel turns it into a 524. */
export const BROWSE_PROXY_OPERATION_TIMEOUT_MS = 75_000;

class BrowseProxyTimeoutError extends Error {
  constructor() {
    super("browse broker operation timed out");
  }
}

/** Resolve a hostname to every A/AAAA address (host-side, for IP pinning). */
async function defaultResolveHost(hostname: string): Promise<string[]> {
  const addrs = await dnsLookup(hostname, { all: true });
  return addrs.map((a) => a.address);
}

/**
 * Launch a PER-CALL chromium with --host-resolver-rules (see `pinnedResolverRules`).
 * Page traffic goes through the confined context's egress proxy, which refuses
 * internal hosts and dials only the address it validated (no rebind); the resolver
 * rules are the backstop for lookups outside that proxy, except the proxy's own
 * 127.0.0.1, which they must leave resolvable. Every page in this browser must
 * therefore open through `openConfinedContext`. The caller closes it.
 */
async function defaultLaunchBrowser(resolverRules: string): Promise<Browser> {
  return launchHeadlessChromium({
    args: [
      `--host-resolver-rules=${resolverRules}`,
      // Network-layer WebRTC confinement (defense-in-depth beneath the per-context
      // RTCPeerConnection removal): forbid non-proxied UDP, so even if a page
      // re-introduced WebRTC it can't open direct UDP ICE candidates to internal
      // hosts. The egress proxy carries no UDP, so this disables WebRTC UDP egress.
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    ],
  });
}

export interface BrowseProxyDeps {
  /** Launches a chromium with the `pinnedResolverRules` rules; defaults to a per-call launch. */
  launchBrowser?: (resolverRules: string) => Promise<Browser>;
  /** Resolves a hostname to its IPs; defaults to OS DNS. Injectable to test rebind rejection. */
  resolveHost?: (hostname: string) => Promise<string[]>;
  /** Per-sandbox rate limiter; defaults to the shared broker limiter (account-drain guard). */
  rateLimiter?: ProxyRateLimiter;
  /** Core browse work; injectable so the public-tunnel deadline remains regression-testable. */
  runBrowseUrl?: (input: BrowseUrlInput, browser: Browser) => Promise<BrowseToolResult>;
  /** Bound slow visual capture before the public tunnel's response deadline. */
  operationTimeoutMs?: number;
  /** Testable cleanup grace for the per-call browser close; production uses the shared default. */
  cleanupDeadlineMs?: number;
  /** DB-backed runner token verification; absent rejects every `rt_` token. */
  runtimeTokenStore?: Pick<RuntimeTokenStore, "verifyBoundTurn">;
  /** DB-owned active attachment and in-flight turn authority for the verified session. */
  resolveRuntimeBrowseAuthority?: (input: {
    sessionId: string;
    turnId: string;
    tokenId: string;
  }) => Promise<RuntimeBrowseAuthority>;
}

interface PinnedHost {
  hostname: string;
  ip: string;
  rule: string;
}

async function pinPublicHost(
  hostname: string,
  resolveHost: (hostname: string) => Promise<string[]>,
): Promise<PinnedHost> {
  const ips = await resolveHost(hostname);
  for (const ip of ips) {
    if (isReservedIp(ip)) throw new Error(`${hostname} resolves to private/reserved IP ${ip} — request blocked`);
  }
  // Prefer an IPv4 answer for the map literal; bracket IPv6.
  const chosen = ips.find((ip) => isIP(ip) === 4) ?? ips[0];
  if (!chosen) throw new Error(`could not resolve ${hostname}`);
  const literal = isIP(chosen) === 6 ? `[${chosen}]` : chosen;
  return { hostname, ip: chosen, rule: `MAP ${hostname} ${literal}` };
}

function wwwAlias(hostname: string): string | null {
  if (isIP(hostname) !== 0 || !hostname.includes(".")) return null;
  return hostname.startsWith("www.") ? hostname.slice(4) : `www.${hostname}`;
}

/**
 * Resolve the URL's host once and validate EVERY answer is a public IP, then return
 * the host-resolver-rules that pin chromium to it. A separately validated apex/www
 * alias is allowed because canonical-site redirects commonly cross that boundary;
 * every other hostname remains `~NOTFOUND`. Throws if the requested host resolves
 * to a private/reserved IP or straddles public+private (a rebinding attempt).
 *
 * In a proxied context Chromium resolves only the proxy's own host, so these rules
 * cover lookups that skip the egress proxy; the proxy itself checks and pins every
 * page request. `EXCLUDE` keeps the proxy's loopback listener resolvable:
 * `MAP * ~NOTFOUND` alone maps it too, and every navigation then fails with
 * `ERR_PROXY_CONNECTION_FAILED`. The cost: traffic that skipped the proxy could
 * still reach 127.0.0.1, so no page may open outside `openConfinedContext`.
 */
export async function pinnedResolverRules(
  url: string,
  resolveHost: (hostname: string) => Promise<string[]>,
): Promise<{ rules: string; ip: string }> {
  const hostname = new URL(url).hostname;
  const primary = await pinPublicHost(hostname, resolveHost);
  const rules = [primary.rule];
  const alias = wwwAlias(hostname);
  if (alias) {
    try {
      // The alias is optional: an absent or private `www` record must never
      // weaken the requested host's protection or make it reachable.
      rules.push((await pinPublicHost(alias, resolveHost)).rule);
    } catch {
      // The requested hostname remains fully pinned. An unvalidated alias is
      // deliberately omitted, so Chromium will still resolve it as NOTFOUND.
    }
  }
  // Pin only the requested host plus its separately validated canonical alias,
  // and map everything else to NOTFOUND except the egress proxy's own address.
  return { rules: `${rules.join(",")},MAP * ~NOTFOUND,EXCLUDE ${EGRESS_PROXY_HOST}`, ip: primary.ip };
}

/** The body fields a sandbox is allowed to influence — parsed + clamped at the boundary (§5 #14). */
export interface BrowseProxyBody {
  url: string;
  viewport?: { width: number; height: number };
  /** Whether the agent asked for on-disk artifacts (the host uses its own temp dir). */
  wantsSave: boolean;
}

export function parseBrowseBody(raw: unknown): BrowseProxyBody | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const url = typeof b.url === "string" ? b.url.trim() : "";
  if (!url || url.length > MAX_URL_LEN) return null;
  let viewport: { width: number; height: number } | undefined;
  if (b.viewport && typeof b.viewport === "object") {
    const v = b.viewport as Record<string, unknown>;
    if (
      typeof v.width === "number" &&
      Number.isFinite(v.width) &&
      typeof v.height === "number" &&
      Number.isFinite(v.height)
    ) {
      viewport = {
        width: Math.max(MIN_VIEWPORT, Math.min(Math.floor(v.width), MAX_VIEWPORT)),
        height: Math.max(MIN_VIEWPORT, Math.min(Math.floor(v.height), MAX_VIEWPORT)),
      };
    }
  }
  const wantsSave = typeof b.save_dir === "string" && b.save_dir.trim().length > 0;
  return { url, viewport, wantsSave };
}

function json(obj: unknown, status: number, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

export interface BrowseProxyResponse {
  result: BrowseToolResult;
  files: Array<{ name: string; base64: string }>;
  /** Host temp dir the artifacts were written to; the client rewrites it to its local save_dir. */
  tempDir: string;
}

export async function handleBrowseProxy(req: Request, deps: BrowseProxyDeps): Promise<Response> {
  const token = BEARER_RE.exec(req.headers.get("Authorization") ?? "")?.[1] ?? null;
  if (!token) return json({ error: "missing token" }, 401);
  let validated: { sandboxName: string; runScope: string };
  if (token.startsWith(RUNTIME_TOKEN_PREFIX)) {
    const expectedSessionId = runtimeProxySessionIdFromRequest(req);
    if (!expectedSessionId) return json({ error: "invalid runtime token", reason: "missing_session_identity" }, 401);
    if (!deps.runtimeTokenStore?.verifyBoundTurn) {
      return json({ error: "runtime verifier unavailable", reason: "runtime_verifier_unavailable" }, 503);
    }
    let verified: VerifyRuntimeTokenResult;
    try {
      verified = await deps.runtimeTokenStore.verifyBoundTurn({
        token,
        audience: RUNTIME_TOKEN_AUDIENCE_BROWSER_BROWSE,
      });
    } catch (err) {
      // Fail closed for the client, loud for the operator: a database/schema fault here
      // disables runner browsing, so it must reach the broker 5xx metric and the log.
      log.warn("runtime browse verification unavailable", {
        event: "runtime_browse_verifier_unavailable",
        session_id: expectedSessionId,
        error: String(err),
      });
      recordBroker5xx({ route: BROWSE_PROXY_PREFIX, sandbox: `session:${expectedSessionId}`, status: 503 });
      return json({ error: "runtime verifier unavailable", reason: "runtime_verifier_unavailable" }, 503);
    }
    if (!verified.ok) return json({ error: "invalid runtime token", reason: verified.reason }, 401);
    if (verified.sessionId !== expectedSessionId || !verified.turnId) {
      return json({ error: "invalid runtime token", reason: "turn_scope_mismatch" }, 401);
    }
    if (!deps.resolveRuntimeBrowseAuthority) {
      return json({ error: "runtime authority unavailable", reason: "runtime_authority_unavailable" }, 503);
    }
    let authority: RuntimeBrowseAuthority;
    try {
      authority = await deps.resolveRuntimeBrowseAuthority({
        sessionId: expectedSessionId,
        turnId: verified.turnId,
        tokenId: verified.tokenId,
      });
    } catch (err) {
      log.warn("runtime browse authority unavailable", {
        event: "runtime_browse_authority_unavailable",
        session_id: expectedSessionId,
        server: runtimeServerName(verified.serverId),
        error: String(err),
      });
      recordBroker5xx({ route: BROWSE_PROXY_PREFIX, sandbox: runtimeServerName(verified.serverId), status: 503 });
      return json({ error: "runtime authority unavailable", reason: "runtime_authority_unavailable" }, 503);
    }
    // Re-read in the authority snapshot: a revoke that landed after verifyBoundTurn
    // (the next turn's start-of-turn sweep) must not ride on the stale verify.
    if (!authority.tokenLive) return json({ error: "invalid runtime token", reason: "revoked" }, 401);
    if (verified.serverId !== authority.activeServerId) {
      return json({ error: "invalid runtime token", reason: "server_mismatch" }, 401);
    }
    if (!authority.turnIsCurrent) {
      return json({ error: "invalid runtime token", reason: "turn_not_current" }, 401);
    }
    validated = { sandboxName: runtimeServerName(verified.serverId), runScope: expectedSessionId };
  } else {
    const sandboxValidated = validateSandboxTokenWithScope(token, SANDBOX_TOKEN_AUDIENCE_BROWSER);
    if (!sandboxValidated) return json({ error: "invalid token" }, 401);
    if (await isSandboxTokenRevoked(token)) return json({ error: "token revoked" }, 401);
    validated = sandboxValidated;
  }

  // Per-sandbox rate limit — shares the broker's account-drain bucket.
  const decision = await (deps.rateLimiter ?? proxyRateLimiter).check(
    proxyRateLimitKey(validated.sandboxName, validated.runScope),
  );
  if (!decision.allowed) {
    return json({ error: "rate limit exceeded" }, 429, {
      "Retry-After": String(Math.ceil(decision.retryAfterMs / 1000)),
    });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const parsed = parseBrowseBody(body);
  if (!parsed) return json({ error: "invalid request" }, 400);

  // Resolve + validate the host ONCE; the egress proxy pins page traffic. A private/straddling
  // host (a rebinding attempt) is surfaced as an isError result so the agent gets a
  // clear reason, not a 500.
  let pinned: { rules: string; ip: string };
  try {
    pinned = await pinnedResolverRules(parsed.url, deps.resolveHost ?? defaultResolveHost);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "host validation failed";
    const blocked: BrowseToolResult = {
      content: [{ type: "text", text: JSON.stringify({ error: msg }) }],
      isError: true,
    };
    return json({ result: blocked, files: [], tempDir: "" } satisfies BrowseProxyResponse, 200);
  }

  const tempDir = parsed.wantsSave ? await mkdtemp(join(tmpdir(), "somic-browse-")) : null;
  let browser: Browser | null = null;
  let operationTimeout: ReturnType<typeof setTimeout> | null = null;
  const closeBrowser = async (): Promise<void> => {
    const active = browser;
    browser = null;
    if (!active) return;
    // This close is reached on the timeout path too, which is exactly when the
    // renderer is most likely wedged — and Playwright's close RPC travels to
    // that same wedged browser. An unbounded close here would replace the
    // operation timeout we just enforced with an identical unbounded wait, and
    // the 504 the caller is owed would never be sent.
    const cleanup = await runCleanupWithDeadline(() => active.close(), deps.cleanupDeadlineMs);
    if (cleanup !== "completed") {
      log.warn("bounded browse broker browser cleanup", {
        sandbox: validated.sandboxName,
        browser_cleanup: cleanup,
      });
    }
  };
  try {
    // Per-call chromium; runBrowseUrl opens the page in a confined context whose
    // egress proxy refuses internal hosts and dials only validated addresses (no
    // rebind). runBrowseUrl's own validateUrl stays as belt-and-suspenders.
    browser = await (deps.launchBrowser ?? defaultLaunchBrowser)(pinned.rules);
    const browse = (deps.runBrowseUrl ?? runBrowseUrl)(
      { url: parsed.url, viewport: parsed.viewport, saveDir: tempDir ?? undefined },
      browser,
    );
    // The timeout wins the response race, but still observe the in-flight work:
    // browser.close() below makes Playwright reject promptly and avoids an
    // unhandled rejection after the 504 has been sent.
    void browse.catch(() => {});
    const result = await Promise.race([
      browse,
      new Promise<never>((_resolve, reject) => {
        operationTimeout = setTimeout(
          () => reject(new BrowseProxyTimeoutError()),
          Math.max(1, deps.operationTimeoutMs ?? BROWSE_PROXY_OPERATION_TIMEOUT_MS),
        );
      }),
    ]);
    if (operationTimeout) {
      clearTimeout(operationTimeout);
      operationTimeout = null;
    }

    const files: Array<{ name: string; base64: string }> = [];
    if (tempDir) {
      let total = 0;
      for (const name of await readdir(tempDir)) {
        const buf = await readFile(join(tempDir, name));
        total += buf.length;
        if (total > MAX_BROWSE_PAYLOAD_BYTES) {
          log.warn("browse artifact payload cap hit — dropping remaining files", { sandbox: validated.sandboxName });
          break;
        }
        files.push({ name, base64: buf.toString("base64") });
      }
    }
    return json({ result, files, tempDir: tempDir ?? "" } satisfies BrowseProxyResponse, 200);
  } catch (err) {
    if (err instanceof BrowseProxyTimeoutError) {
      log.warn("browse operation timed out before public tunnel deadline", { sandbox: validated.sandboxName });
      await closeBrowser();
      recordBroker5xx({ route: BROWSE_PROXY_PREFIX, sandbox: validated.sandboxName, status: 504 });
      return json(
        {
          error: "browser_broker_timeout",
          code: "BROWSER_BROKER_TIMEOUT",
          message: "The browser broker stopped this slow operation before the public tunnel timed out.",
        },
        504,
      );
    }
    log.warn("browse failed", { sandbox: validated.sandboxName, error: String(err) });
    recordBroker5xx({ route: BROWSE_PROXY_PREFIX, sandbox: validated.sandboxName, status: 500 });
    return json({ error: "browse_failed" }, 500);
  } finally {
    if (operationTimeout) clearTimeout(operationTimeout);
    await closeBrowser();
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
