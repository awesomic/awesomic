import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { type CustomProxyProbeDeps, type CustomProxyProbeSocket, probeCustomProxy } from "../custom-proxy-probe.ts";

const TOKEN = "probe-token-never-logged";
const PUBLIC = "93.184.216.34";
const input = { baseUrl: "https://proxy.example.com:8443/gateway", hostname: "proxy.example.com", token: TOKEN };

class FakeSocket extends EventEmitter implements CustomProxyProbeSocket {
  written: string[] = [];
  destroyed = false;
  timeoutMs?: number;
  timeoutCallback?: () => void;
  write(data: string) {
    this.written.push(data);
  }
  destroy() {
    this.destroyed = true;
    this.emit("close");
  }
  setTimeout(ms: number, callback: () => void) {
    this.timeoutMs = ms;
    this.timeoutCallback = callback;
  }
}

interface Scenario {
  /** Addresses returned per lookup call; the last entry repeats. */
  resolutions?: string[][];
  lookupFails?: boolean;
  status?: number;
  outcome?: "error" | "timeout" | "close" | "garbage" | "cert_invalid";
}

function harness(scenario: Scenario) {
  const lookups: string[] = [];
  const connects: { host: string; port: number; servername: string }[] = [];
  const sockets: FakeSocket[] = [];
  const deps: CustomProxyProbeDeps = {
    lookup: async (hostname) => {
      if (scenario.lookupFails) throw new Error("ENOTFOUND");
      const resolutions = scenario.resolutions ?? [[PUBLIC]];
      const addresses = resolutions[Math.min(lookups.length, resolutions.length - 1)] ?? [];
      lookups.push(hostname);
      return addresses.map((address) => ({ address }));
    },
    connect: (options) => {
      connects.push(options);
      const socket = new FakeSocket();
      sockets.push(socket);
      queueMicrotask(() => {
        if (scenario.outcome === "error") return socket.emit("error", new Error("ECONNREFUSED"));
        // What a rebound address looks like: the peer answers but cannot present
        // a certificate for the proxy hostname, so `secureConnect` never fires.
        if (scenario.outcome === "cert_invalid") {
          const error = new Error("Hostname/IP does not match certificate's altnames");
          (error as Error & { code: string }).code = "ERR_TLS_CERT_ALTNAME_INVALID";
          return socket.emit("error", error);
        }
        if (scenario.outcome === "timeout") return socket.timeoutCallback?.();
        if (scenario.outcome === "close") return socket.emit("close");
        socket.emit("secureConnect");
        if (scenario.outcome === "garbage") return socket.emit("data", Buffer.from("not http\r\n"));
        socket.emit("data", Buffer.from("HTTP/1.1 "));
        socket.emit("data", Buffer.from(`${scenario.status ?? 200} Whatever\r\ncontent-length: 5\r\n\r\nhello`));
      });
      return socket;
    },
  };
  return { deps, lookups, connects, sockets };
}

describe("probeCustomProxy", () => {
  test("pins the socket to the validated address, keeps SNI and Host on the real hostname, and sends the bearer", async () => {
    const h = harness({ status: 200 });
    expect(await probeCustomProxy(input, h.deps)).toBe("ok");
    expect(h.lookups).toEqual(["proxy.example.com"]);
    expect(h.connects).toEqual([{ host: PUBLIC, port: 8443, servername: "proxy.example.com" }]);
    const socket = h.sockets[0] as FakeSocket;
    expect(socket.written).toHaveLength(1);
    const request = socket.written[0] as string;
    expect(request.startsWith("GET /gateway HTTP/1.1\r\n")).toBe(true);
    expect(request).toContain("\r\nHost: proxy.example.com:8443\r\n");
    expect(request).toContain(`\r\nAuthorization: Bearer ${TOKEN}\r\n`);
    expect(request).toContain("\r\nConnection: close\r\n");
    expect(socket.timeoutMs).toBe(5000);
    expect(socket.destroyed).toBe(true);
  });

  test("defaults to port 443 and path / for a bare root", async () => {
    const h = harness({ status: 200 });
    await probeCustomProxy({ ...input, baseUrl: "https://proxy.example.com" }, h.deps);
    expect(h.connects[0]?.port).toBe(443);
    expect((h.sockets[0] as FakeSocket).written[0]?.startsWith("GET / HTTP/1.1\r\n")).toBe(true);
  });

  test("a rebinding resolver cannot redirect the connection after validation", async () => {
    const h = harness({ resolutions: [[PUBLIC], ["10.0.0.5"]], status: 200 });
    expect(await probeCustomProxy(input, h.deps)).toBe("ok");
    expect(h.lookups).toHaveLength(1);
    expect(h.connects.map((c) => c.host)).toEqual([PUBLIC]);
  });

  test("a name resolving to any reserved address is refused before any connection", async () => {
    for (const address of ["169.254.169.254", "10.0.0.5", "127.0.0.1", "fd00::1", "100.100.100.200", "::1"]) {
      const h = harness({ resolutions: [[PUBLIC, address]] });
      expect(await probeCustomProxy(input, h.deps)).toBe("reserved_address");
      expect(h.connects).toHaveLength(0);
    }
  });

  test("401 and 403 mean the token was rejected", async () => {
    expect(await probeCustomProxy(input, harness({ status: 401 }).deps)).toBe("rejected");
    expect(await probeCustomProxy(input, harness({ status: 403 }).deps)).toBe("rejected");
  });

  test("accepts 404 and 3xx without following redirects", async () => {
    for (const status of [404, 301, 302, 307, 500]) {
      const h = harness({ status });
      expect(await probeCustomProxy(input, h.deps)).toBe("ok");
      expect(h.connects).toHaveLength(1);
    }
  });

  test("DNS failure, empty resolution, and socket errors, timeouts, or hangups are unreachable", async () => {
    const dnsFail = harness({ lookupFails: true });
    expect(await probeCustomProxy(input, dnsFail.deps)).toBe("unreachable");
    expect(dnsFail.connects).toHaveLength(0);
    expect(await probeCustomProxy(input, harness({ resolutions: [[]] }).deps)).toBe("unreachable");
    for (const outcome of ["error", "timeout", "close", "garbage"] as const) {
      const h = harness({ outcome });
      expect(await probeCustomProxy(input, h.deps)).toBe("unreachable");
      expect((h.sockets[0] as FakeSocket).destroyed).toBe(true);
    }
  });
});

describe("resolveCustomProxyAddresses", () => {
  test("returns the resolved public addresses and refuses reserved, empty, or failing answers", async () => {
    const { resolveCustomProxyAddresses } = await import("../custom-proxy-probe.ts");
    expect(await resolveCustomProxyAddresses("proxy.example.com", async () => [{ address: "93.184.216.34" }])).toEqual({
      ok: true,
      addresses: ["93.184.216.34"],
    });
    expect(
      await resolveCustomProxyAddresses("proxy.example.com", async () => [
        { address: "93.184.216.34" },
        { address: "10.0.0.5" },
      ]),
    ).toEqual({ ok: false, reason: "reserved_address" });
    expect(await resolveCustomProxyAddresses("proxy.example.com", async () => [])).toEqual({
      ok: false,
      reason: "unreachable",
    });
    expect(
      await resolveCustomProxyAddresses("proxy.example.com", async () => {
        throw new Error("ENOTFOUND");
      }),
    ).toEqual({ ok: false, reason: "unreachable" });
  });
});

describe("TLS is the control that keeps a rebound address from receiving the token", () => {
  test("a peer that cannot present a valid certificate for the hostname gets no bearer token", async () => {
    const h = harness({ outcome: "cert_invalid" });
    expect(await probeCustomProxy(input, h.deps)).toBe("unreachable");
    // The connection was attempted, so this is a handshake failure and not an
    // earlier refusal — the address policy passed and TLS is what stopped it.
    expect(h.connects).toHaveLength(1);
    const socket = h.sockets[0] as FakeSocket;
    // The request is written only from the `secureConnect` handler, so a failed
    // handshake means no request line, no Host, and no Authorization header.
    expect(socket.written).toEqual([]);
    expect(socket.written.join("")).not.toContain(TOKEN);
    expect(socket.destroyed).toBe(true);
  });

  test("the bearer token is written only after the handshake succeeds", async () => {
    const h = harness({ status: 200 });
    const connected = h.deps.connect({ host: PUBLIC, port: 443, servername: input.hostname });
    // Same socket shape as a real probe, but `secureConnect` has not fired yet.
    expect((connected as FakeSocket).written).toEqual([]);
    expect(await probeCustomProxy(input, h.deps)).toBe("ok");
    const probed = h.sockets[1] as FakeSocket;
    expect(probed.written.join("")).toContain(`Authorization: Bearer ${TOKEN}`);
  });

  test("the probe passes nothing that could weaken certificate validation", async () => {
    const h = harness({ status: 200 });
    await probeCustomProxy(input, h.deps);
    // Anything beyond these three keys — `rejectUnauthorized`, a `ca` bundle, a
    // replacement `checkServerIdentity` — would move the trust decision off the
    // hostname and break the argument above. Verification stays at tls defaults.
    expect(Object.keys(h.connects[0] ?? {}).sort()).toEqual(["host", "port", "servername"]);
    expect(h.connects[0]?.servername).toBe(input.hostname);
  });
});
