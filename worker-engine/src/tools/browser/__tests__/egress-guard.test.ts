import { describe, expect, test } from "bun:test";
import type { BrowserContext } from "playwright-core";
import { SsrfGuardRejectionError } from "../../browser-utils.ts";
import {
  type BrowserEgressPolicy,
  decideBrowserRequest,
  guardContextEgress,
  isAllowedInternalUrl,
  type ResolveHost,
  resolveEgressTarget,
} from "../egress-guard.ts";

/** Stand-in DNS: Docker service names and rebinding names resolve private, the rest public. */
const DNS: Record<string, string[]> = {
  "example.com": ["93.184.216.34"],
  "cdn.example.com": ["151.101.1.1", "2a04:4e42::1"],
  localhost: ["127.0.0.1", "::1"],
  redis: ["172.18.0.3"],
  "pptx-sidecar": ["172.18.0.7"],
  "metadata.attacker.example": ["169.254.169.254"],
  "straddle.attacker.example": ["93.184.216.34", "10.0.0.5"],
};
const resolveHost: ResolveHost = async (hostname) => {
  const answer = DNS[hostname];
  if (!answer) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
  return answer;
};

const ARTIFACT_PREFIX = "http://localhost:3000/agent/sessions/sess-1/files/";
const policy: BrowserEgressPolicy = { allowedInternalPrefixes: [ARTIFACT_PREFIX] };

async function blocked(url: string, p: BrowserEgressPolicy = policy): Promise<boolean> {
  return !(await decideBrowserRequest(url, p, resolveHost)).allow;
}

describe("decideBrowserRequest", () => {
  test("blocks reserved IP literals on every network scheme", async () => {
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "https://10.0.0.5:5432/",
      "http://127.0.0.1:3000/api/admin",
      "http://192.168.1.1/",
      "http://100.100.100.200/",
      "http://[::1]:6379/",
      "http://[fd00::1]/",
      "ws://169.254.169.254/",
      "wss://127.0.0.1/socket",
    ]) {
      expect(await blocked(url)).toBe(true);
    }
  });

  test("blocks names that resolve internal: localhost, Docker services, metadata, straddling answers", async () => {
    expect(await blocked("http://localhost:3000/api/admin")).toBe(true);
    expect(await blocked("http://redis:6379/")).toBe(true);
    expect(await blocked("http://pptx-sidecar:8080/render")).toBe(true);
    expect(await blocked("https://metadata.attacker.example/latest/meta-data/")).toBe(true);
    expect(await blocked("https://straddle.attacker.example/")).toBe(true);
  });

  test("fails closed on unresolvable names, unparseable URLs and non-network schemes", async () => {
    expect(await blocked("https://unknown.invalid/")).toBe(true);
    expect(await blocked("http://worker.localhost/")).toBe(true);
    expect(await blocked("not a url")).toBe(true);
    expect(await blocked("file:///etc/passwd")).toBe(true);
    expect(await blocked("ftp://example.com/x")).toBe(true);
  });

  test("allows public hosts, public IP literals and in-renderer schemes", async () => {
    expect(await blocked("https://example.com/")).toBe(false);
    expect(await blocked("https://cdn.example.com/font.woff2")).toBe(false);
    expect(await blocked("https://93.184.216.34/")).toBe(false);
    expect(await blocked("wss://example.com/socket")).toBe(false);
    expect(await blocked("data:image/png;base64,AAAA")).toBe(false);
    expect(await blocked("blob:https://example.com/0b7c")).toBe(false);
  });

  test("allows only the capture's own artifact prefix on the internal origin", async () => {
    expect(await blocked(`${ARTIFACT_PREFIX}index.html`)).toBe(false);
    expect(await blocked(`${ARTIFACT_PREFIX}images/hero.png`)).toBe(false);
    // Same origin, different route: still internal, still blocked.
    expect(await blocked("http://localhost:3000/agent/sessions/sess-2/files/index.html")).toBe(true);
    expect(await blocked("http://localhost:3000/api/admin/users")).toBe(true);
    // No policy: the artifact route is just another internal URL.
    expect(await blocked(`${ARTIFACT_PREFIX}index.html`, {})).toBe(true);
  });
});

describe("isAllowedInternalUrl", () => {
  test("normalizes before matching, so traversal cannot climb out of the prefix", () => {
    expect(isAllowedInternalUrl(`${ARTIFACT_PREFIX}../../../../api/admin`, policy)).toBe(false);
    expect(isAllowedInternalUrl(`${ARTIFACT_PREFIX}%2e%2e/%2E%2E/sess-2/files/x`, policy)).toBe(false);
    expect(isAllowedInternalUrl(`${ARTIFACT_PREFIX}dir/../index.html`, policy)).toBe(true);
  });

  test("rejects encoded separators, credentials, sibling ports and prefix look-alikes", () => {
    expect(isAllowedInternalUrl(`${ARTIFACT_PREFIX}..%2f..%2fapi`, policy)).toBe(false);
    expect(isAllowedInternalUrl(`${ARTIFACT_PREFIX}..%5Capi`, policy)).toBe(false);
    expect(isAllowedInternalUrl("http://user:pw@localhost:3000/agent/sessions/sess-1/files/x", policy)).toBe(false);
    expect(isAllowedInternalUrl("http://localhost:30001/agent/sessions/sess-1/files/x", policy)).toBe(false);
    expect(isAllowedInternalUrl("http://localhost:3000/agent/sessions/sess-1/files-other/x", policy)).toBe(false);
  });

  test("ignores a prefix that does not end in a path separator", () => {
    const loose: BrowserEgressPolicy = { allowedInternalPrefixes: ["http://localhost:3000/agent"] };
    expect(isAllowedInternalUrl("http://localhost:3000/agent-admin", loose)).toBe(false);
  });
});

describe("resolveEgressTarget", () => {
  test("an allowed public name carries the validated address the proxy must dial", async () => {
    // The proxy dials this address instead of re-resolving the name, so a DNS
    // answer that changes after the check (rebinding) is never used.
    expect(await resolveEgressTarget("https://cdn.example.com/a.css", policy, resolveHost)).toEqual({
      allow: true,
      connectHost: "151.101.1.1",
    });
    expect(await resolveEgressTarget("https://93.184.216.34/", policy, resolveHost)).toEqual({
      allow: true,
      connectHost: "93.184.216.34",
    });
  });

  test("the capture's own artifact prefix is dialed by name; everything internal is refused", async () => {
    expect(await resolveEgressTarget(`${ARTIFACT_PREFIX}index.html`, policy, resolveHost)).toEqual({
      allow: true,
      connectHost: "localhost",
    });
    expect((await resolveEgressTarget("http://localhost:3000/api/admin", policy, resolveHost)).allow).toBe(false);
    expect((await resolveEgressTarget("https://redis:6379/", policy, resolveHost)).allow).toBe(false);
    expect((await resolveEgressTarget("data:text/plain,x", policy, resolveHost)).allow).toBe(false);
  });
});

interface FakeRequest {
  url(): string;
  isNavigationRequest(): boolean;
  frame(): { parentFrame(): unknown };
  redirectedFrom(): FakeRequest | null;
  resourceType(): string;
}

/** Drives each channel `guardContextEgress` installs on a context. */
function fakeContext() {
  let routeHandler: ((route: unknown) => Promise<void>) | null = null;
  let wsHandler: ((ws: unknown) => Promise<void>) | null = null;
  const listeners: Record<string, Array<(payload: unknown) => void>> = {};
  let initScripts = 0;
  const context = {
    route: async (_pattern: string, handler: (route: unknown) => Promise<void>) => {
      routeHandler = handler;
    },
    routeWebSocket: async (_pattern: string, handler: (ws: unknown) => Promise<void>) => {
      wsHandler = handler;
    },
    addInitScript: async () => {
      initScripts += 1;
    },
    on: (event: string, listener: (payload: unknown) => void) => {
      listeners[event] = [...(listeners[event] ?? []), listener];
    },
  } as unknown as BrowserContext;

  const request = (
    url: string,
    opts: { mainFrame?: boolean; redirectedFrom?: string; resourceType?: string } = {},
  ): FakeRequest => ({
    resourceType: () => opts.resourceType ?? (opts.mainFrame ? "document" : "image"),
    url: () => url,
    isNavigationRequest: () => Boolean(opts.mainFrame),
    frame: () => ({ parentFrame: () => (opts.mainFrame ? null : {}) }),
    redirectedFrom: () => (opts.redirectedFrom ? request(opts.redirectedFrom) : null),
  });

  return {
    context,
    initScripts: () => initScripts,
    async route(url: string, opts: { mainFrame?: boolean; resourceType?: string } = {}) {
      const outcome = { aborted: null as string | null, continued: false };
      await routeHandler?.({
        request: () => request(url, opts),
        abort: async (reason: string) => {
          outcome.aborted = reason;
        },
        continue: async () => {
          outcome.continued = true;
        },
      });
      return outcome;
    },
    async websocket(url: string) {
      const outcome = { closed: false, connected: false };
      await wsHandler?.({
        url: () => url,
        close: async () => {
          outcome.closed = true;
        },
        connectToServer: () => {
          outcome.connected = true;
        },
      });
      return outcome;
    },
    emitRedirectHop(from: string, to: string) {
      for (const listener of listeners.request ?? []) listener(request(to, { redirectedFrom: from }));
    },
  };
}

describe("guardContextEgress", () => {
  test("aborts internal requests before they are sent and records a blocked main-frame navigation", async () => {
    const fake = fakeContext();
    const guard = await guardContextEgress(fake.context, policy, { resolveHost });

    expect((await fake.route("http://redis:6379/", {})).aborted).toBe("blockedbyclient");
    expect(guard.blockedNavigationUrl).toBeNull();
    expect((await fake.route("https://cdn.example.com/app.css")).continued).toBe(true);
    expect((await fake.route(`${ARTIFACT_PREFIX}index.html`, { mainFrame: true })).continued).toBe(true);

    expect((await fake.route("http://127.0.0.1:3000/", { mainFrame: true })).aborted).toBe("blockedbyclient");
    expect(guard.blockedNavigationUrl).toBe("http://127.0.0.1:3000/");
    // A request the filter blocked never produced output; the capture stays clean.
    await guard.assertClean();
  });

  test("a redirect hop to an internal address taints the capture (Playwright never routes redirect hops)", async () => {
    const fake = fakeContext();
    const guard = await guardContextEgress(fake.context, policy, { resolveHost });
    fake.emitRedirectHop("https://example.com/r", "http://169.254.169.254/latest/meta-data/");
    await expect(guard.assertClean()).rejects.toBeInstanceOf(SsrfGuardRejectionError);
    expect(guard.violation).toBe("http://169.254.169.254/latest/meta-data/");
  });

  test("a redirect hop that stays public or inside the artifact prefix does not taint", async () => {
    const fake = fakeContext();
    const guard = await guardContextEgress(fake.context, policy, { resolveHost });
    fake.emitRedirectHop("https://example.com/", "https://cdn.example.com/");
    fake.emitRedirectHop(`${ARTIFACT_PREFIX}dir`, `${ARTIFACT_PREFIX}dir/`);
    await guard.assertClean();
  });

  test("a tainting redirect hop delivered right after the first drain still fails the capture", async () => {
    const fake = fakeContext();
    let barriers = 0;
    const guard = await guardContextEgress(fake.context, policy, {
      resolveHost,
      // The browser sent this redirect hop before the seal, but Playwright
      // delivers it only once the first drain has finished.
      barrier: async () => {
        barriers += 1;
        if (barriers === 1) fake.emitRedirectHop("https://example.com/r", "http://169.254.169.254/latest/meta-data/");
      },
    });
    fake.emitRedirectHop("https://example.com/", "https://cdn.example.com/");
    await expect(guard.assertClean()).rejects.toBeInstanceOf(SsrfGuardRejectionError);
    expect(guard.violation).toBe("http://169.254.169.254/latest/meta-data/");
  });

  test("sealing refuses every later request and WebSocket, public ones included", async () => {
    const fake = fakeContext();
    const guard = await guardContextEgress(fake.context, policy, { resolveHost, barrier: async () => {} });
    await guard.assertClean();
    expect((await fake.route("https://cdn.example.com/late.css")).aborted).toBe("blockedbyclient");
    expect((await fake.route(`${ARTIFACT_PREFIX}late.png`)).aborted).toBe("blockedbyclient");
    expect(await fake.websocket("wss://example.com/socket")).toEqual({ closed: true, connected: false });
  });

  test("events that keep arriving after the seal fail closed", async () => {
    const fake = fakeContext();
    const guard = await guardContextEgress(fake.context, policy, {
      resolveHost,
      barrier: async () => fake.emitRedirectHop("https://example.com/r", "https://cdn.example.com/late.png"),
    });
    await expect(guard.assertClean()).rejects.toThrow(/did not settle/);
  });

  test("WebSockets get the same decision; WebRTC is removed from every realm", async () => {
    const fake = fakeContext();
    await guardContextEgress(fake.context, policy, { resolveHost });
    expect(await fake.websocket("ws://169.254.169.254/")).toEqual({ closed: true, connected: false });
    expect(await fake.websocket("ws://localhost:6379/")).toEqual({ closed: true, connected: false });
    expect(await fake.websocket("wss://example.com/socket")).toEqual({ closed: false, connected: true });
    expect(fake.initScripts()).toBe(1);
  });

  test("resolves each host once per context", async () => {
    const fake = fakeContext();
    const lookups: string[] = [];
    await guardContextEgress(fake.context, policy, {
      resolveHost: async (hostname) => {
        lookups.push(hostname);
        return resolveHost(hostname);
      },
    });
    await fake.route("https://cdn.example.com/a.css");
    await fake.route("https://cdn.example.com/b.js");
    await fake.route("https://example.com/");
    expect(lookups).toEqual(["cdn.example.com", "example.com"]);
  });
});
