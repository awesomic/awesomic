/**
 * Network confinement for every Studio-launched Chromium that loads
 * user-controlled content: URL import, Trends/OG thumbnails, task previews,
 * browse_url, and HTML-to-PDF/PPTX exports.
 *
 * Validating only the top-level URL is not enough. Once the page is loaded,
 * it can open iframes, images, fetches, WebSockets, workers, prefetches and
 * new navigations to the worker's own API, Docker service names, or cloud
 * metadata, and the capture then saves what Chromium rendered.
 *
 * The boundary is the network layer. `openConfinedContext` gives every
 * confined context its own forward proxy (`egress-proxy.ts`), and Chromium
 * sends all of that context's traffic through it, loopback included. That
 * covers channels no in-browser hook sees: speculation-rules prefetch,
 * SharedWorker/Worker traffic, WebSocketStream, fetchLater, worklet modules
 * and redirect hops. The proxy checks every request and tunnel against the
 * capture's policy, then connects to the exact address it validated, so DNS
 * rebinding cannot slip an internal host in between.
 *
 * On top of that, in the browser:
 *  1. `context.route` refuses an internal request before Chromium sends it. A
 *     refused main-frame navigation becomes a typed `SsrfGuardRejectionError`
 *     (`gotoGuarded`).
 *  2. Redirect hops (which Playwright never routes) are checked as they
 *     happen. A hop to an internal destination taints the capture, and
 *     `assertClean()` then discards it before anything is saved.
 *  3. `routeWebSocket` applies the same decision to page WebSockets.
 *  4. WebRTC is not proxied (UDP), so an init script removes
 *     RTCPeerConnection from every window realm.
 * Service workers are blocked for confined contexts.
 *
 * One exception: a capture can name the internal URL prefix of its own
 * artifact, such as `http://localhost:3000/agent/sessions/<id>/files/`.
 * Requests under that exact prefix are allowed. Every other internal URL is
 * still blocked, including other paths on the same origin.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Browser, BrowserContext, BrowserContextOptions, Page, Request } from "playwright-core";
import { isReservedIp } from "../../security/egress-policy.ts";
import { SsrfGuardRejectionError } from "../browser-utils.ts";
import { type EgressTarget, startEgressProxy } from "./egress-proxy.ts";

/** What a capture may reach beyond the public internet. */
export interface BrowserEgressPolicy {
  /**
   * Absolute URL prefixes (each ending in `/`) for the capture's own artifact
   * route on an internal origin. Everything else that is internal stays blocked.
   */
  readonly allowedInternalPrefixes?: readonly string[];
  /**
   * Answers a GET/HEAD inside `allowedInternalPrefixes` from the worker instead
   * of the egress proxy. A capture of a Studio-served page needs it: Studio
   * answers Chromium's own navigation (always `Sec-Fetch-Dest: document`) with
   * the share page. The page's files are served the same way so they share the
   * reader's size limits. Requests outside the prefixes never reach it; they
   * keep the decision above and the proxy.
   */
  readonly serveAllowedInternal?: AllowedInternalServer;
}

/** The bytes, status and headers the worker read for one allowed internal URL. */
export interface ServedInternalResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

export type AllowedInternalServer = (url: string, method: string) => Promise<ServedInternalResponse>;

/** Methods `serveAllowedInternal` answers; any other method to an allowed internal URL is refused. */
const SERVED_INTERNAL_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

export type BrowserEgressDecision = { readonly allow: true } | { readonly allow: false; readonly reason: string };

/** Resolve a hostname to every A/AAAA address. Injectable for tests. */
export type ResolveHost = (hostname: string) => Promise<string[]>;

async function defaultResolveHost(hostname: string): Promise<string[]> {
  const answers = await dnsLookup(hostname, { all: true });
  return answers.map((answer) => answer.address);
}

/** Schemes that never leave the renderer (inline or in-memory bodies). */
const NON_NETWORK_PROTOCOLS = new Set(["data:", "blob:", "about:"]);
/** The only network schemes a confined page may use. */
const NETWORK_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);
/** An encoded `/` or `\` can rewrite the path a server routes after the prefix matched. */
const ENCODED_SEPARATOR = /%(?:2f|5c)/i;

const ALLOW: BrowserEgressDecision = { allow: true };
const SEALED: BrowserEgressDecision = { allow: false, reason: "context_sealed" };

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/**
 * True when `rawUrl` falls under one of the policy's internal artifact prefixes.
 * Both sides are compared in normalized WHATWG form, so a `..` (or `%2e%2e`)
 * segment cannot climb out of the prefix. Credentials and encoded path
 * separators never match.
 */
export function isAllowedInternalUrl(rawUrl: string, policy: BrowserEgressPolicy): boolean {
  const prefixes = policy.allowedInternalPrefixes ?? [];
  if (prefixes.length === 0) return false;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  const href = url.href;
  return prefixes.some((prefix) => {
    let normalized: string;
    try {
      normalized = new URL(prefix).href;
    } catch {
      return false;
    }
    if (!normalized.endsWith("/") || !href.startsWith(normalized)) return false;
    return !ENCODED_SEPARATOR.test(href.slice(normalized.length));
  });
}

/**
 * Decide where a confined page may connect for `rawUrl`. Fails closed: an
 * unparseable URL, an unknown scheme, or a name that does not resolve is
 * refused. An allowed public target carries the validated address the proxy
 * must dial. The capture's own artifact prefix is dialed by its hostname.
 */
export async function resolveEgressTarget(
  rawUrl: string,
  policy: BrowserEgressPolicy,
  resolveHost: ResolveHost = defaultResolveHost,
): Promise<EgressTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { allow: false, reason: "unparseable_url" };
  }
  if (!NETWORK_PROTOCOLS.has(url.protocol)) return { allow: false, reason: "scheme_not_allowed" };
  if (isAllowedInternalUrl(rawUrl, policy)) return { allow: true, connectHost: url.hostname };

  const host = stripBrackets(url.hostname);
  if (isIP(host) !== 0) {
    return isReservedIp(host) ? { allow: false, reason: "reserved_ip" } : { allow: true, connectHost: host };
  }

  let addresses: string[];
  try {
    addresses = await resolveHost(host);
  } catch {
    return { allow: false, reason: "unresolvable_host" };
  }
  if (addresses.length === 0) return { allow: false, reason: "unresolvable_host" };
  if (addresses.some((address) => isReservedIp(address))) return { allow: false, reason: "resolves_to_reserved_ip" };
  // Prefer IPv4: the dialed address is the one that was validated, never re-resolved.
  return { allow: true, connectHost: addresses.find((address) => isIP(address) === 4) ?? (addresses[0] as string) };
}

/** Decide whether a confined page may send a request to `rawUrl` (see {@link resolveEgressTarget}). */
export async function decideBrowserRequest(
  rawUrl: string,
  policy: BrowserEgressPolicy,
  resolveHost: ResolveHost = defaultResolveHost,
): Promise<BrowserEgressDecision> {
  let protocol: string;
  try {
    protocol = new URL(rawUrl).protocol;
  } catch {
    return { allow: false, reason: "unparseable_url" };
  }
  if (NON_NETWORK_PROTOCOLS.has(protocol)) return ALLOW;
  const target = await resolveEgressTarget(rawUrl, policy, resolveHost);
  return target.allow ? ALLOW : target;
}

/**
 * One DNS answer per host per context, shared by the in-browser checks and the
 * proxy, so both judge, and the proxy dials, the same addresses.
 */
export function cachingResolver(resolveHost: ResolveHost = defaultResolveHost): ResolveHost {
  const answers = new Map<string, Promise<string[]>>();
  return (hostname) => {
    let answer = answers.get(hostname);
    if (!answer) {
      answer = resolveHost(hostname);
      answers.set(hostname, answer);
    }
    return answer;
  };
}

/**
 * Per-context guard handle. Callers must `await assertClean()` after the last
 * page interaction and before they persist or return anything the page
 * produced.
 */
export interface ContextEgressGuard {
  /** URL of the main-frame navigation the route filter aborted; `null` while none was. */
  blockedNavigationUrl: string | null;
  /** First redirect hop that targeted an internal destination; `null` while clean. */
  violation: string | null;
  /** True once `assertClean()` started; the context and its proxy then refuse all new traffic. */
  readonly sealed: boolean;
  /**
   * Seal the context and verify it. From this call on every new request and
   * WebSocket is refused. Then it waits until every browser event sent before
   * the seal has been checked. Throws `SsrfGuardRejectionError` when the
   * capture is tainted, or when the events do not settle.
   */
  assertClean(): Promise<void>;
}

/** Test seams: inject a resolver instead of OS DNS, and the browser round trip used as the seal barrier. */
export interface EgressGuardDeps {
  resolveHost?: ResolveHost;
  barrier?: () => Promise<unknown>;
}

/**
 * Barrier round trips the seal waits through. Each round trip delivers the
 * events the browser sent before it. Once the context is sealed, only hops of
 * requests already in flight can add new events, so a few rounds are enough.
 * A chain that is still producing events after this many rounds fails closed.
 */
const EGRESS_SEAL_MAX_ROUNDS = 5;

/** True only for a top-level document navigation (sub-resources and iframes are excluded). */
function isMainFrameNavigation(request: Pick<Request, "isNavigationRequest" | "frame">): boolean {
  try {
    return request.isNavigationRequest() && request.frame().parentFrame() === null;
  } catch {
    // Playwright throws from frame() for service-worker requests; those are never
    // the main navigation (and service workers are blocked for confined contexts).
    return false;
  }
}

/** Install the in-browser egress checks on `context`. Prefer {@link openConfinedContext}, which adds the proxy. */
export async function guardContextEgress(
  context: BrowserContext,
  policy: BrowserEgressPolicy = {},
  deps: EgressGuardDeps = {},
): Promise<ContextEgressGuard> {
  // A page with many assets on one CDN asks DNS once.
  const resolveHost = cachingResolver(deps.resolveHost ?? defaultResolveHost);
  const decide = (rawUrl: string) => decideBrowserRequest(rawUrl, policy, resolveHost);

  const pendingChecks = new Set<Promise<void>>();
  let eventsSeen = 0;
  const track = (check: Promise<void>) => {
    eventsSeen += 1;
    pendingChecks.add(check);
    void check.finally(() => pendingChecks.delete(check));
  };

  // A browser round trip. Playwright delivers events in order, so the reply
  // arrives after every event the browser sent before the request.
  const barrier = deps.barrier ?? (() => context.cookies());
  let sealed = false;

  const guard: ContextEgressGuard = {
    blockedNavigationUrl: null,
    violation: null,
    get sealed() {
      return sealed;
    },
    async assertClean() {
      // Seal first. Without it, a redirect hop or response delivered just after
      // the drain would taint the context after this call already returned
      // "clean", and the caller would save the output anyway.
      sealed = true;
      let settled = false;
      for (let round = 0; round < EGRESS_SEAL_MAX_ROUNDS; round += 1) {
        const eventsBefore = eventsSeen;
        // A closed or crashed context produces no further events, so a failed round trip still counts.
        await Promise.resolve()
          .then(barrier)
          .catch(() => {});
        await Promise.allSettled([...pendingChecks]);
        // Settled once a full round trip delivered no new event.
        if (eventsSeen === eventsBefore) {
          settled = true;
          break;
        }
      }
      if (guard.violation !== null) {
        throw new SsrfGuardRejectionError(
          `Capture reached an internal address (${guard.violation}) and was discarded (browser egress guard)`,
        );
      }
      if (!settled) {
        throw new SsrfGuardRejectionError(
          "Capture egress did not settle after sealing; output discarded (browser egress guard)",
        );
      }
    },
  };
  const taint = (url: string) => {
    guard.violation ??= url;
  };

  await context.route("**/*", async (route) => {
    const request = route.request();
    const requestUrl = request.url();
    const decision = sealed ? SEALED : await decide(requestUrl);
    if (!decision.allow) {
      if (isMainFrameNavigation(request)) guard.blockedNavigationUrl ??= requestUrl;
      await route.abort("blockedbyclient").catch(() => {});
      return;
    }
    // The capture's own files, inside its allowed prefix only: answered by the
    // worker (see `serveAllowedInternal`) instead of going through the egress
    // proxy. Out-of-prefix internal URLs were already refused above, and
    // everything else continues to the proxy.
    if (policy.serveAllowedInternal && isAllowedInternalUrl(requestUrl, policy)) {
      try {
        if (!SERVED_INTERNAL_METHODS.has(request.method())) throw new Error("method not served");
        await route.fulfill(await policy.serveAllowedInternal(requestUrl, request.method()));
      } catch {
        await route.abort("failed").catch(() => {});
      }
      return;
    }
    await route.continue().catch(() => {});
  });

  // Playwright continues redirect hops without calling the route handler. The
  // proxy refuses an internal hop at the network layer; this check also marks
  // the capture as tainted, so it fails as an SSRF attempt instead of saving a
  // page with an error frame in it.
  context.on("request", (request: Request) => {
    if (!request.redirectedFrom()) return;
    track(
      decide(request.url()).then((decision) => {
        if (!decision.allow) taint(request.url());
      }),
    );
  });

  await context.routeWebSocket("**/*", async (ws) => {
    const decision = sealed ? SEALED : await decide(ws.url());
    if (!decision.allow) {
      await ws.close();
      return;
    }
    ws.connectToServer();
  });

  // WebRTC is UDP, which no proxy carries; remove it from every window realm.
  await context.addInitScript(() => {
    const realm = globalThis as unknown as Record<string, unknown>;
    try {
      delete realm.RTCPeerConnection;
      delete realm.webkitRTCPeerConnection;
    } catch {
      // These globals are configurable in Chromium, so deletion succeeds.
    }
  });

  return guard;
}

/**
 * The one way to open a browser context that loads user-controlled content:
 * all traffic through a per-context egress proxy, service workers blocked, and
 * the in-browser checks installed. The proxy closes with the context.
 */
export async function openConfinedContext(
  browser: Browser,
  options: BrowserContextOptions,
  policy: BrowserEgressPolicy = {},
  deps: EgressGuardDeps = {},
): Promise<{ context: BrowserContext; guard: ContextEgressGuard }> {
  const resolveHost = cachingResolver(deps.resolveHost ?? defaultResolveHost);
  let guard: ContextEgressGuard | null = null;
  const proxy = await startEgressProxy({
    resolveTarget: (rawUrl) => resolveEgressTarget(rawUrl, policy, resolveHost),
    isSealed: () => guard?.sealed ?? false,
  });
  let context: BrowserContext | null = null;
  try {
    // No `bypass`: Playwright then routes loopback through the proxy as well.
    context = await browser.newContext({ ...options, serviceWorkers: "block", proxy: { server: proxy.server } });
    context.once("close", () => void proxy.close());
    guard = await guardContextEgress(context, policy, { ...deps, resolveHost });
    return { context, guard };
  } catch (error) {
    await context?.close().catch(() => {});
    await proxy.close();
    throw error;
  }
}

/**
 * Navigate with the context's egress guard wired into the ERROR TYPE. When the
 * guard aborted the main-frame navigation, the failure is re-thrown as
 * `SsrfGuardRejectionError` (the same typed rejection `validateUrl` and
 * `validateResolvedUrl` throw), so `classifyBrowseFailure`'s `instanceof` check
 * catches every SSRF guard before any message matching runs. Any other
 * navigation failure passes through untouched.
 */
export async function gotoGuarded(
  page: Page,
  url: string,
  options: Parameters<Page["goto"]>[1],
  guard: ContextEgressGuard,
): ReturnType<Page["goto"]> {
  try {
    return await page.goto(url, options);
  } catch (error) {
    if (guard.blockedNavigationUrl !== null) {
      throw new SsrfGuardRejectionError(
        `Navigation to ${guard.blockedNavigationUrl} was blocked: reserved/private address (browser egress guard)`,
      );
    }
    throw error;
  }
}
