import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";
import { type EgressTarget, startEgressProxy } from "../egress-proxy.ts";

/** Stands in for an internal service: records every request that reaches it. */
let internal: ReturnType<typeof Bun.serve>;
const internalHits: string[] = [];

beforeAll(() => {
  internal = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      internalHits.push(new URL(req.url).pathname);
      return new Response("internal body", { headers: { "x-upstream": "internal" } });
    },
  });
});

afterAll(() => {
  internal?.stop(true);
});

/** Send one absolute-form HTTP request through the proxy, as Chromium does for plain HTTP. */
async function viaProxy(proxyServer: string, targetUrl: string): Promise<{ status: number; body: string }> {
  const { hostname, port } = new URL(proxyServer);
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: hostname, port: Number(port) }, () => {
      const host = new URL(targetUrl).host;
      socket.write(`GET ${targetUrl} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    });
    let raw = "";
    socket.on("data", (chunk) => {
      raw += chunk.toString();
    });
    socket.on("end", () => {
      const status = Number(raw.split(" ")[1]);
      resolve({ status, body: raw.slice(raw.indexOf("\r\n\r\n") + 4) });
    });
    socket.on("error", reject);
  });
}

/** Open a CONNECT tunnel through the proxy and return its status line. */
async function connectVia(proxyServer: string, authority: string): Promise<string> {
  const { hostname, port } = new URL(proxyServer);
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: hostname, port: Number(port) }, () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    socket.once("data", (chunk) => {
      resolve(chunk.toString().split("\r\n")[0] ?? "");
      socket.destroy();
    });
    socket.on("error", reject);
  });
}

describe("egress proxy", () => {
  test("refuses a request its policy refuses, and the internal service never hears it", async () => {
    internalHits.length = 0;
    const proxy = await startEgressProxy({
      resolveTarget: async () => ({ allow: false, reason: "reserved_ip" }),
      isSealed: () => false,
    });
    try {
      const response = await viaProxy(proxy.server, `http://127.0.0.1:${internal.port}/secret`);
      expect(response.status).toBe(403);
      expect(response.body).not.toContain("internal body");
      expect(await connectVia(proxy.server, `127.0.0.1:${internal.port}`)).toContain("403");
      expect(internalHits).toEqual([]);
    } finally {
      await proxy.close();
    }
  });

  test("dials the validated address, never the name the page asked for (DNS rebinding)", async () => {
    internalHits.length = 0;
    const asked: string[] = [];
    // The check validated `rebind.example` to this address; the proxy must
    // connect there even though the name itself is not resolvable here.
    const proxy = await startEgressProxy({
      resolveTarget: async (url): Promise<EgressTarget> => {
        asked.push(url);
        return { allow: true, connectHost: "127.0.0.1" };
      },
      isSealed: () => false,
    });
    try {
      const response = await viaProxy(proxy.server, `http://rebind.example:${internal.port}/page?x=1`);
      expect(response.status).toBe(200);
      expect(response.body).toContain("internal body");
      expect(asked).toEqual([`http://rebind.example:${internal.port}/page?x=1`]);
      expect(internalHits).toEqual(["/page"]);
    } finally {
      await proxy.close();
    }
  });

  test("checks a CONNECT tunnel as an https URL of its host and port", async () => {
    const asked: string[] = [];
    const proxy = await startEgressProxy({
      resolveTarget: async (url) => {
        asked.push(url);
        return { allow: false, reason: "resolves_to_reserved_ip" };
      },
      isSealed: () => false,
    });
    try {
      expect(await connectVia(proxy.server, "metadata.attacker.example:443")).toContain("403");
      expect(asked).toEqual(["https://metadata.attacker.example:443/"]);
    } finally {
      await proxy.close();
    }
  });

  /** An upstream that accepts a connection and never answers; resolves each accepted socket's close. */
  async function silentUpstream() {
    const accepted: Array<Promise<void>> = [];
    let onAccept: () => void = () => {};
    const firstAccept = new Promise<void>((resolve) => {
      onAccept = resolve;
    });
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      accepted.push(new Promise<void>((resolve) => socket.once("close", () => resolve())));
      onAccept();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    return { server, port: (server.address() as net.AddressInfo).port, firstAccept, accepted };
  }

  test("close() destroys a plain-HTTP upstream socket that is still waiting for an answer", async () => {
    const upstream = await silentUpstream();
    const proxy = await startEgressProxy({
      resolveTarget: async () => ({ allow: true, connectHost: "127.0.0.1" }),
      isSealed: () => false,
    });
    try {
      const pending = viaProxy(proxy.server, `http://public.example:${upstream.port}/slow`).catch(() => null);
      await upstream.firstAccept;
      await proxy.close();
      // Resolves only when the upstream side of the connection is gone.
      await upstream.accepted[0];
      await pending;
    } finally {
      upstream.server.close();
    }
  });

  test("the browser dropping its request also drops the upstream socket", async () => {
    const upstream = await silentUpstream();
    const proxy = await startEgressProxy({
      resolveTarget: async () => ({ allow: true, connectHost: "127.0.0.1" }),
      isSealed: () => false,
    });
    try {
      const { hostname, port } = new URL(proxy.server);
      const client = net.connect({ host: hostname, port: Number(port) }, () => {
        client.write(`GET http://public.example:${upstream.port}/slow HTTP/1.1\r\nHost: public.example\r\n\r\n`);
      });
      client.on("error", () => {});
      await upstream.firstAccept;
      client.destroy();
      await upstream.accepted[0];
    } finally {
      await proxy.close();
      upstream.server.close();
    }
  });

  test("once sealed, refuses everything without asking the policy", async () => {
    internalHits.length = 0;
    const asked: string[] = [];
    const proxy = await startEgressProxy({
      resolveTarget: async (url) => {
        asked.push(url);
        return { allow: true, connectHost: "127.0.0.1" };
      },
      isSealed: () => true,
    });
    try {
      expect((await viaProxy(proxy.server, `http://127.0.0.1:${internal.port}/late`)).status).toBe(403);
      expect(await connectVia(proxy.server, `127.0.0.1:${internal.port}`)).toContain("403");
      expect(asked).toEqual([]);
      expect(internalHits).toEqual([]);
    } finally {
      await proxy.close();
    }
  });
});
