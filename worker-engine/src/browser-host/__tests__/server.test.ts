import { describe, expect, spyOn, test } from "bun:test";
import { BROWSER_TICKET_OPS, encodeBrowserTicket } from "@/browser/ticket-format.ts";
import { BROWSER_HOST_PROTOCOL } from "@/shared/browser-contract.ts";
import { CdpClient, CdpRouter } from "../cdp.ts";
import { HostError } from "../errors.ts";
import type { BrowserHost } from "../host.ts";
import { claimedUser, errorResponse, HOST_ROUTES, matchRoute, startHostServer } from "../server.ts";
import { Viewer } from "../stream.ts";

const U = "5f1e2d3c-4b5a-4968-8776-655443322110";
const T = "a1b2c3d4-e5f6-4789-8abc-def012345678";
const P = "0b9c6b2e-3a4d-4f5e-8a6b-7c8d9e0f1a2b";
const at = (path: string) => new URL(path, "https://host.test");

describe("host routes (the worker's host-client paths)", () => {
  test("every ticket op has a route", () => {
    expect([...new Set(HOST_ROUTES.map((route) => route.op))].sort()).toEqual([...BROWSER_TICKET_OPS].sort());
  });

  test("routes map to their action, ticket op, user and tab", () => {
    expect(matchRoute("GET", at("/health"))).toEqual({ action: "health", op: "health", userId: null, tabId: null });
    expect(matchRoute("POST", at(`/users/${U}/start`))).toMatchObject({ action: "start", op: "start", userId: U });
    expect(matchRoute("GET", at(`/users/${U}/tabs`))).toMatchObject({ action: "list_tabs", op: "tabs" });
    expect(matchRoute("POST", at(`/users/${U}/tabs`))).toMatchObject({ action: "open_tab", op: "tabs" });
    expect(matchRoute("DELETE", at(`/users/${U}/tabs/${T}`))).toEqual({
      action: "close_tab",
      op: "tabs",
      userId: U,
      tabId: T,
    });
    expect(matchRoute("POST", at(`/users/${U}/tabs/${T}/navigate`))).toMatchObject({ op: "tabs", tabId: T });
    expect(matchRoute("GET", at(`/users/${U}/tabs/${T}/site-cookies`))).toMatchObject({ op: "site_cookies", tabId: T });
    expect(matchRoute("POST", at(`/users/${U}/forget-site`))).toMatchObject({ op: "forget_site" });
    expect(matchRoute("POST", at(`/users/${U}/shared-logins`))).toMatchObject({ action: "shared_logins", op: "start" });
    expect(matchRoute("GET", at(`/stream?tab=${T}`))).toEqual({
      action: "stream",
      op: "stream",
      userId: null,
      tabId: T,
    });
    expect(matchRoute("GET", at(`/users/${U}/stream?tab=${T}`))).toMatchObject({ userId: U, tabId: T });
  });

  test("anything else does not match", () => {
    expect(matchRoute("GET", at(`/users/${U}/start`))).toBeNull();
    expect(matchRoute("POST", at("/users/not-a-uuid/start"))).toBeNull();
    expect(matchRoute("GET", at("/stream"))).toBeNull();
    expect(matchRoute("GET", at("/stream?tab=x"))).toBeNull();
    expect(matchRoute("GET", at("/json/version"))).toBeNull();
  });

  test("user and tab ids follow the shared contract's uuid rule on the route and in the ticket alike", () => {
    // Version 0 / variant 0: the shape of a uuid, but not one the worker mints.
    const loose = "5f1e2d3c-4b5a-0968-0776-655443322110";
    expect(matchRoute("GET", at(`/users/${loose}/tabs`))).toBeNull();
    expect(matchRoute("DELETE", at(`/users/${U}/tabs/${loose}`))).toBeNull();
    expect(() => encodeBrowserTicket(new Uint8Array(32), { op: "tabs", userId: loose, projectId: P }, 0)).toThrow();
    expect(() =>
      encodeBrowserTicket(new Uint8Array(32), { op: "tabs", userId: U, projectId: P, tabId: loose }, 0),
    ).toThrow();
    // Any case is the same id: both path ids come out lowercase, the form tickets bind and VM users derive from.
    expect(matchRoute("DELETE", at(`/users/${U.toUpperCase()}/tabs/${T.toUpperCase()}`))).toEqual({
      action: "close_tab",
      op: "tabs",
      userId: U,
      tabId: T,
    });
    const upper = encodeBrowserTicket(
      new Uint8Array(32),
      { op: "stream", userId: U.toUpperCase(), projectId: P, tabId: T },
      Date.now(),
    );
    expect(claimedUser(upper)).toBe(U);
  });

  test("the stream's user comes from the ticket (verified afterwards)", () => {
    const ticket = encodeBrowserTicket(
      new Uint8Array(32),
      { op: "stream", userId: U, projectId: P, tabId: T },
      Date.now(),
    );
    expect(claimedUser(ticket)).toBe(U);
    expect(claimedUser("garbage")).toBeNull();
  });
});

describe("error answers", () => {
  const answer = async (error: unknown) => {
    const response = errorResponse(error, "agent");
    return { status: response.status, body: (await response.json()) as { code: string } };
  };

  test("a CDP command Chrome refused or never answered fails the action (422), never the browser", async () => {
    const written: Array<{ id: number }> = [];
    const router = new CdpRouter((raw) => written.push(JSON.parse(raw)));
    const cdp = new CdpClient(router);
    const refused = cdp.send("Input.dispatchMouseEvent").catch((error: unknown) => error);
    router.receive(JSON.stringify({ id: written[0]?.id, error: { code: -32000, message: "No target" } }));
    const timedOut = await cdp.send("Page.reload", {}, undefined, 5).catch((error: unknown) => error);
    for (const error of [await refused, timedOut]) {
      expect(await answer(error)).toEqual({
        status: 422,
        body: expect.objectContaining({ code: "browser_action_failed" }),
      });
    }
  });

  test("typed errors keep their code; anything unexpected is browser_unavailable", async () => {
    expect(await answer(new HostError("browser_stale_ref", "stale"))).toEqual({
      status: 409,
      body: expect.objectContaining({ code: "browser_stale_ref" }),
    });
    const original = console.error;
    console.error = () => undefined;
    try {
      expect((await answer(new Error("boom"))).body.code).toBe("browser_unavailable");
    } finally {
      console.error = original;
    }
  });
});

describe("health", () => {
  test("reports the host protocol, session and running users", async () => {
    const key = new Uint8Array(32).fill(9);
    const projectId = "0b9c6b2e-3a4d-4f5e-8a6b-7c8d9e0f1a2b";
    const host = { users: () => [] } as unknown as BrowserHost;
    const server = startHostServer({ host, key, projectId, hostSessionId: "session-1", port: 0 });
    try {
      const ticket = encodeBrowserTicket(key, { op: "health", userId: null, projectId }, Date.now());
      const response = await fetch(`http://127.0.0.1:${server.port}/health`, {
        headers: { authorization: `Bearer ${ticket}` },
      });
      expect(await response.json()).toEqual({
        ok: true,
        protocol: BROWSER_HOST_PROTOCOL,
        host_session_id: "session-1",
        users: [],
      });
    } finally {
      server.stop(true);
    }
  });
});

test("socket sends retain Bun results and measure backpressure through drain", () => {
  let handlers: { open(ws: unknown): void; drain(ws: unknown): void } | undefined;
  const serve = spyOn(Bun, "serve").mockImplementation(((options: { websocket: typeof handlers }) => {
    handlers = options.websocket;
    return {};
  }) as unknown as typeof Bun.serve);
  let viewer: Viewer | undefined;
  let result = -1;
  let drained = false;
  const browser = {
    attachViewer: (_tab: string, socket: ConstructorParameters<typeof Viewer>[0]) => {
      viewer = new Viewer(socket);
      return viewer;
    },
    viewerDrained: () => {
      expect(Number.isFinite(viewer?.pacer.drainBytesPerSecond)).toBe(true);
      drained = true;
    },
  };
  try {
    startHostServer({
      host: { get: () => browser } as unknown as BrowserHost,
      key: new Uint8Array(32),
      projectId: P,
      hostSessionId: "test",
      port: 0,
    });
    const ws = {
      data: { userId: U, tabId: T, viewer: undefined },
      send: () => result,
      getBufferedAmount: () => 0,
      close: () => undefined,
    };
    if (!handlers) throw new Error("Missing socket handlers");
    handlers.open(ws);
    if (!viewer) throw new Error("Missing viewer");
    expect(viewer.socket.sendBinary(new Uint8Array(30_000))).toBe(-1);
    expect(viewer.pacer.drainBytesPerSecond).toBe(Infinity);
    handlers.drain(ws);
    expect(drained).toBe(true);
    const rate = viewer.pacer.drainBytesPerSecond;
    result = 0;
    expect(viewer.socket.sendBinary(new Uint8Array(30_000))).toBe(0);
    expect(viewer.pacer.drainBytesPerSecond).toBe(rate);
    result = 30_000;
    expect(viewer.socket.sendBinary(new Uint8Array(30_000))).toBe(30_000);
  } finally {
    serve.mockRestore();
  }
});
