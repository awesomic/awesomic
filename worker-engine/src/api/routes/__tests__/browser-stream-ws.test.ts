import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { initCors } from "@/api/middleware/cors.ts";
import { PROJECT_ID, TAB_1, USER_A } from "@/browser/__tests__/browser-fakes.ts";
import { BrowserError } from "@/browser/service-contract.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  BROWSER_FILE_CHOOSER_MAX_BYTES,
  BROWSER_FRAME_HEADER_BYTES,
  BROWSER_STREAM_CLOSE,
  BROWSER_VIEWER_MESSAGE_MAX_BYTES,
  decodeBrowserFrame,
  encodeBrowserFrame,
} from "@/shared/browser-contract.ts";
import {
  type BrowserStreamRuntime,
  type BrowserStreamSocketData,
  createBrowserStreamRelay,
  type HostSocket,
} from "../browser-stream-ws.ts";

const APP_ORIGIN = "https://studio.example.com";
const PATH = `/projects/${PROJECT_ID}/browser/tabs/${TAB_1}/stream`;

beforeEach(() => initCors([APP_ORIGIN, "http://localhost:5173"]));
afterEach(() => initCors([]));

const signedIn = { userId: USER_A, teamId: "t" } as AuthContext;

function upgradeRequest(headers: Record<string, string> = {}, path = PATH) {
  return new Request(`http://worker.test${path}`, {
    headers: { upgrade: "websocket", origin: APP_ORIGIN, ...headers },
  });
}

function setup(
  overrides: {
    auth?: AuthContext | null;
    canRead?: boolean;
    openStream?: () => Promise<{ url: string; protocol: string }>;
    shuttingDown?: () => boolean;
    rateLimit?: (req: Request) => Promise<Response | null>;
    authenticate?: () => Promise<AuthContext | null>;
  } = {},
) {
  const events: string[] = [];
  const dials: Array<{ url: string; protocol: string; socket: FakeHostSocket }> = [];
  const runtime: BrowserStreamRuntime = {
    service: {
      openStream:
        overrides.openStream ?? (async () => ({ url: "wss://host.vercel.run/stream?tab=x", protocol: "ticket-1" })),
    },
    attachViewer: () => {
      events.push("attach");
      return () => events.push("detach");
    },
    noteViewerInput: () => events.push("input"),
    recordNavigation: (_p, _u, url, title) => events.push(`navigated:${url}:${title}`),
    noteNewTab: () => events.push("new-tab"),
  };
  const relay = createBrowserStreamRelay({
    pool: {} as PgPool,
    runtime,
    isShuttingDown: overrides.shuttingDown,
    rateLimit: overrides.rateLimit,
    authenticate: overrides.authenticate ?? (async () => (overrides.auth === undefined ? signedIn : overrides.auth)),
    canReadProject: async () => overrides.canRead ?? true,
    dialHost: (url, protocol) => {
      const socket = new FakeHostSocket();
      dials.push({ url, protocol, socket });
      return socket;
    },
  });
  const upgrades: Array<{ data: BrowserStreamSocketData }> = [];
  const server = {
    upgrade: (_req: Request, options: { data: BrowserStreamSocketData }) => {
      upgrades.push(options);
      return true;
    },
  };
  return { relay, server: server as never, upgrades, events, dials };
}

class FakeHostSocket implements HostSocket {
  readyState = 0;
  binaryType = "blob";
  onopen: HostSocket["onopen"] = null;
  onmessage: HostSocket["onmessage"] = null;
  onclose: HostSocket["onclose"] = null;
  onerror: HostSocket["onerror"] = null;
  sent: Array<string | Uint8Array | ArrayBufferLike> = [];
  closedWith: number | null = null;
  send(data: string | Uint8Array | ArrayBufferLike) {
    this.sent.push(data);
  }
  close(code?: number) {
    this.closedWith = code ?? 1000;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
}

function fakeViewer(data: BrowserStreamSocketData, initialBuffered = 0) {
  let buffered = initialBuffered;
  const sent: Array<string | Uint8Array> = [];
  const closes: Array<{ code: number; reason?: string }> = [];
  let pings = 0;
  let sendResult = 1;
  const ws = {
    data,
    send: (message: string | Uint8Array) => {
      if (sendResult !== 0) sent.push(message);
      if (sendResult === -1) buffered += typeof message === "string" ? Buffer.byteLength(message) : message.byteLength;
      return sendResult;
    },
    close: (code: number, reason?: string) => closes.push({ code, reason }),
    ping: () => {
      pings += 1;
    },
    getBufferedAmount: () => buffered,
  };
  return {
    ws: ws as never,
    sent,
    closes,
    pings: () => pings,
    buffered: () => buffered,
    setSendResult(result: number) {
      sendResult = result;
    },
    setBuffered(next: number) {
      buffered = next;
    },
  };
}

describe("browser stream upgrade", () => {
  test("a rate-limited address is refused before any session or browser work", async () => {
    let opened = false;
    const { relay, server, upgrades } = setup({
      rateLimit: async () => new Response(JSON.stringify({ code: "RATE_LIMITED" }), { status: 429 }),
      openStream: async () => {
        opened = true;
        return { url: "wss://h/", protocol: "t" };
      },
    });
    const response = await relay.upgrade(server, upgradeRequest(), new URL(`http://w${PATH}`));
    expect(response?.status).toBe(429);
    expect(opened).toBe(false);
    expect(upgrades).toEqual([]);
  });

  test("a failure while preparing the upgrade answers a JSON 500 instead of escaping", async () => {
    const { relay, server } = setup({
      authenticate: async () => {
        throw new Error("db down");
      },
    });
    const response = await relay.upgrade(server, upgradeRequest(), new URL(`http://w${PATH}`));
    expect(response?.status).toBe(500);
    expect(await response?.json()).toMatchObject({ code: "INTERNAL_ERROR" });
  });

  test("only a GET websocket upgrade to a tab's stream path is taken", () => {
    const { relay } = setup();
    expect(relay.shouldUpgrade(upgradeRequest(), new URL(`http://w${PATH}`))).toBe(true);
    expect(relay.shouldUpgrade(new Request(`http://w${PATH}`), new URL(`http://w${PATH}`))).toBe(false);
    expect(relay.shouldUpgrade(upgradeRequest(), new URL(`http://w/projects/${PROJECT_ID}/events`))).toBe(false);
  });

  test("a foreign or missing Origin is 403 before any session or browser work", async () => {
    let opened = 0;
    const { relay, server, upgrades } = setup({
      openStream: async () => {
        opened += 1;
        return { url: "wss://x", protocol: "p" };
      },
    });
    for (const headers of [{ origin: "https://evil.example.com" }, { origin: "https://studio.example.com.evil.com" }]) {
      const res = await relay.upgrade(server, upgradeRequest(headers), new URL(`http://w${PATH}`));
      expect(res?.status).toBe(403);
    }
    const noOrigin = new Request(`http://worker.test${PATH}`, { headers: { upgrade: "websocket" } });
    expect((await relay.upgrade(server, noOrigin, new URL(`http://w${PATH}`)))?.status).toBe(403);
    expect(opened).toBe(0);
    expect(upgrades).toEqual([]);
  });

  test("no session is 401; no project access is 404", async () => {
    const anonymous = setup({ auth: null });
    expect(
      (await anonymous.relay.upgrade(anonymous.server, upgradeRequest(), new URL(`http://w${PATH}`)))?.status,
    ).toBe(401);
    const stranger = setup({ canRead: false });
    expect((await stranger.relay.upgrade(stranger.server, upgradeRequest(), new URL(`http://w${PATH}`)))?.status).toBe(
      404,
    );
  });

  test("another person's tab is 404 and is never upgraded", async () => {
    const { relay, server, upgrades } = setup({
      openStream: async () => {
        throw new BrowserError("browser_tab_not_found", "This tab was closed");
      },
    });
    const res = await relay.upgrade(server, upgradeRequest(), new URL(`http://w${PATH}`));
    expect(res?.status).toBe(404);
    expect(upgrades).toEqual([]);
  });

  test("a draining worker refuses new streams so the app reconnects to the other worker", async () => {
    const { relay, server, upgrades } = setup({ shuttingDown: () => true });
    expect((await relay.upgrade(server, upgradeRequest(), new URL(`http://w${PATH}`)))?.status).toBe(503);
    expect(upgrades).toEqual([]);
  });

  test("an allowed upgrade carries the person and the host dial target", async () => {
    const { relay, server, upgrades } = setup();
    expect(await relay.upgrade(server, upgradeRequest(), new URL(`http://w${PATH}`))).toBeUndefined();
    expect(upgrades[0]?.data).toMatchObject({
      projectId: PROJECT_ID,
      userId: USER_A,
      dial: { url: "wss://host.vercel.run/stream?tab=x", protocol: "ticket-1" },
    });
  });
});

describe("browser stream relay", () => {
  /** The relay's viewer-message handler; Bun types it optional, the relay always sets it. */
  function viewerMessage(relay: { websocketHandler: { message?: (ws: never, data: string) => unknown } }) {
    const handler = relay.websocketHandler.message;
    if (!handler) throw new Error("the relay has no viewer message handler");
    return handler;
  }
  async function connected(options: { buffered?: number; shuttingDown?: () => boolean } = {}) {
    const harness = setup({ shuttingDown: options.shuttingDown });
    await harness.relay.upgrade(harness.server, upgradeRequest(), new URL(`http://w${PATH}`));
    const data = harness.upgrades[0]?.data as BrowserStreamSocketData;
    const viewer = fakeViewer(data, options.buffered);
    harness.relay.websocketHandler.open?.(viewer.ws);
    const host = harness.dials[0]?.socket as FakeHostSocket;
    return { ...harness, viewer, host };
  }

  test("dials the host with the ticket as the subprotocol and pipes both ways", async () => {
    const { dials, viewer, host, relay, events } = await connected();
    expect(dials[0]).toMatchObject({ url: "wss://host.vercel.run/stream?tab=x", protocol: "ticket-1" });
    expect(host.binaryType).toBe("arraybuffer");
    viewerMessage(relay as never)(viewer.ws as never, JSON.stringify({ type: "visible", value: true }));
    expect(host.sent).toEqual([]);
    host.open();
    expect(host.sent).toEqual([JSON.stringify({ type: "visible", value: true })]);
    viewerMessage(relay as never)(viewer.ws as never, JSON.stringify({ type: "text", text: "hi" }));
    expect(host.sent).toHaveLength(2);
    const frame = new Uint8Array([1, 2, 3]).buffer;
    host.onmessage?.({ data: frame });
    host.onmessage?.({
      data: JSON.stringify({ type: "navigated", tab_id: TAB_1, url: "https://example.com/", title: "Ex" }),
    });
    expect(viewer.sent[0]).toEqual(new Uint8Array([1, 2, 3]));
    expect(events).toContain("navigated:https://example.com/:Ex");
    // Showing the tab is not input; typing is.
    expect(events.filter((event) => event === "input")).toHaveLength(1);
  });

  test("a hidden tab stops counting as activity until the app shows it again", async () => {
    const { viewer, host, relay, events } = await connected();
    host.open();
    const send = (message: unknown) => viewerMessage(relay as never)(viewer.ws as never, JSON.stringify(message));
    expect(events).toEqual(["attach"]);
    send({ type: "visible", value: false });
    expect(events).toEqual(["attach", "detach"]);
    // A hidden viewer's messages (lag reports, a stray viewport) are not the person using the browser.
    send({ type: "slow", behind_ms: 900 });
    send({ type: "visible", value: false });
    expect(events).toEqual(["attach", "detach"]);
    send({ type: "visible", value: true });
    send({ type: "visible", value: true });
    send({ type: "text", text: "hi" });
    expect(events).toEqual(["attach", "detach", "attach", "input"]);
    // Every message, visibility included, still reaches the host so it stops and resumes frames.
    expect(host.sent).toHaveLength(6);
    relay.websocketHandler.close?.(viewer.ws, 1000, "");
    expect(events).toEqual(["attach", "detach", "attach", "input", "detach"]);
  });

  test("a viewer closed while hidden ends nothing twice", async () => {
    const { viewer, relay, events } = await connected();
    viewerMessage(relay as never)(viewer.ws as never, JSON.stringify({ type: "visible", value: false }));
    relay.websocketHandler.close?.(viewer.ws, 1000, "");
    expect(events).toEqual(["attach", "detach"]);
  });

  test("a title that arrives after the navigation names the history entry once", async () => {
    const { host, events } = await connected();
    host.open();
    const tab = (title: string) =>
      JSON.stringify({ type: "tab", tab: { tab_id: TAB_1, url: "https://example.com/", title } });
    host.onmessage?.({
      data: JSON.stringify({ type: "navigated", tab_id: TAB_1, url: "https://example.com/", title: "" }),
    });
    host.onmessage?.({ data: tab("") });
    host.onmessage?.({ data: tab("Example Domain") });
    host.onmessage?.({ data: tab("Example Domain") });
    expect(events.filter((event) => event.startsWith("navigated:"))).toEqual([
      "navigated:https://example.com/:",
      "navigated:https://example.com/:Example Domain",
    ]);
  });

  test("a tab the stream had not seen (a page-opened popup) tells the person's devices once", async () => {
    const { host, events, viewer } = await connected();
    host.open();
    const popup = "55555555-5555-4555-8555-555555555555";
    const tabMessage = (tab_id: string) => JSON.stringify({ type: "tab", tab: { tab_id, url: "about:blank" } });
    host.onmessage?.({ data: tabMessage(TAB_1) });
    expect(events).not.toContain("new-tab");
    host.onmessage?.({ data: tabMessage(popup) });
    host.onmessage?.({ data: tabMessage(popup) });
    expect(events.filter((event) => event === "new-tab")).toHaveLength(1);
    expect(viewer.sent).toHaveLength(3);
  });

  test("a file chooser answer up to the file budget is relayed as-is", async () => {
    const { relay, viewer, host } = await connected();
    host.open();
    const answer = JSON.stringify({
      type: "file_chooser_answer",
      files: [{ name: "a.pdf", mime: "application/pdf", data_base64: "A".repeat(1_000_000) }],
    });
    viewerMessage(relay as never)(viewer.ws as never, answer);
    expect(host.sent).toEqual([answer]);
    expect(relay.websocketHandler.maxPayloadLength).toBe(BROWSER_VIEWER_MESSAGE_MAX_BYTES);
    expect(BROWSER_VIEWER_MESSAGE_MAX_BYTES).toBeGreaterThan((BROWSER_FILE_CHOOSER_MAX_BYTES * 4) / 3);
  });

  test("a one-second stall at 72 fps fills the byte window and keeps only the newest pending", async () => {
    const { viewer, host, relay, upgrades } = await connected();
    viewer.setSendResult(-1);
    // 72 captures over one simulated second; no wall-clock sleeps.
    const bytes = (seq: number) =>
      encodeBrowserFrame(
        { seq, width: 1280, height: 800, ts: (seq * 1000) / 72 },
        new Uint8Array(128 * 1024 - BROWSER_FRAME_HEADER_BYTES),
      );
    for (let seq = 0; seq < 72; seq++) {
      host.onmessage?.({ data: bytes(seq) });
      expect(viewer.sent).toHaveLength(Math.min(seq + 1, 2));
      expect(viewer.buffered()).toBeLessThanOrEqual(256 * 1024);
      expect(upgrades[0]?.data.outgoing).toHaveLength(seq < 2 ? 0 : 1);
    }
    expect(viewer.sent[0]).toEqual(bytes(0));
    const newest = upgrades[0]?.data.outgoing[0] as Uint8Array;
    expect(decodeBrowserFrame(newest)?.header.seq).toBe(71);
    expect(newest).toEqual(bytes(71));
    viewer.setBuffered(0);
    viewer.setSendResult(1);
    relay.websocketHandler.drain?.(viewer.ws);
    relay.websocketHandler.drain?.(viewer.ws);
    expect(viewer.sent).toEqual([bytes(0), bytes(1), bytes(71)]);
    relay.websocketHandler.close?.(viewer.ws, 1000, "");
  });

  test("positive sends use a 256 KiB byte window and drain resumes before empty", async () => {
    const { viewer, host, relay, upgrades } = await connected({ buffered: 128 * 1024 });
    const frame = (value: number) => new Uint8Array(64 * 1024).fill(value);
    host.onmessage?.({ data: frame(1) });
    expect(viewer.sent).toEqual([frame(1)]);
    viewer.setBuffered(224 * 1024);
    host.onmessage?.({ data: frame(2) });
    viewer.setBuffered(256 * 1024);
    host.onmessage?.({ data: "control" });
    host.onmessage?.({ data: frame(3) });
    expect(upgrades[0]?.data.outgoing).toEqual(["control", frame(3)]);
    // Positive sends can leave bytes queued; a drain callback need not mean zero.
    viewer.setBuffered(128 * 1024);
    relay.websocketHandler.drain?.(viewer.ws);
    expect(viewer.sent).toEqual([frame(1), "control", frame(3)]);
    relay.websocketHandler.drain?.(viewer.ws);
    expect(viewer.sent).toHaveLength(3);
    relay.websocketHandler.close?.(viewer.ws, 1000, "");
  });

  test("accepted backpressure resumes the final frame on a partial drain", async () => {
    const { viewer, host, relay } = await connected({ buffered: 192 * 1024 });
    const frame = (value: number) => new Uint8Array(64 * 1024).fill(value);
    viewer.setSendResult(-1);
    host.onmessage?.({ data: frame(1) });
    host.onmessage?.({ data: frame(2) });
    host.onmessage?.({ data: frame(3) });
    expect(viewer.sent).toEqual([frame(1)]);
    viewer.setBuffered(128 * 1024);
    relay.websocketHandler.drain?.(viewer.ws);
    expect(viewer.sent).toEqual([frame(1), frame(3)]);
    expect(viewer.buffered()).toBe(192 * 1024);
    relay.websocketHandler.drain?.(viewer.ws);
    expect(viewer.sent).toHaveLength(2);
    relay.websocketHandler.close?.(viewer.ws, 1000, "");
  });

  test("a frame fits exactly at the window boundary but not one byte over", async () => {
    const { viewer, host, relay } = await connected({ buffered: 192 * 1024 + 1 });
    const frame = new Uint8Array(64 * 1024);
    host.onmessage?.({ data: frame });
    expect(viewer.sent).toEqual([]);
    viewer.setBuffered(192 * 1024);
    relay.websocketHandler.drain?.(viewer.ws);
    expect(viewer.sent).toEqual([frame]);
    relay.websocketHandler.close?.(viewer.ws, 1000, "");
  });

  test("oversized frames wait for an empty socket and recover the final newest frame", async () => {
    const { viewer, host, relay } = await connected({ buffered: 1 });
    const frame = new Uint8Array(300 * 1024);
    host.onmessage?.({ data: frame });
    expect(viewer.sent).toEqual([]);
    viewer.setBuffered(0);
    viewer.setSendResult(-1);
    relay.websocketHandler.drain?.(viewer.ws);
    expect(viewer.buffered()).toBe(frame.byteLength);
    host.onmessage?.({ data: new Uint8Array([1]) });
    host.onmessage?.({ data: new Uint8Array([2]) });
    expect(viewer.sent).toEqual([frame]);
    viewer.setBuffered(0);
    viewer.setSendResult(1);
    relay.websocketHandler.drain?.(viewer.ws);
    expect(viewer.sent).toEqual([frame, new Uint8Array([2])]);
    relay.websocketHandler.close?.(viewer.ws, 1000, "");
  });

  test("input goes upstream at once while the viewer is backed up with frames, and only one frame waits", async () => {
    const { viewer, host, relay, upgrades } = await connected({ buffered: 256 * 1024 });
    host.open();
    for (let seq = 0; seq < 10; seq++) host.onmessage?.({ data: new Uint8Array([seq]) });
    expect(viewer.sent).toEqual([]);
    expect(upgrades[0]?.data.outgoing).toEqual([new Uint8Array([9])]);
    const click = JSON.stringify({ type: "mouse", event: "down", x: 1, y: 1, button: "left", clicks: 1, modifiers: 0 });
    viewerMessage(relay as never)(viewer.ws as never, click);
    expect(host.sent).toEqual([click]);
    relay.websocketHandler.close?.(viewer.ws, 1000, "");
  });

  test("JPEG relay compression is disabled", () => {
    expect(setup().relay.websocketHandler.perMessageDeflate).toBe(false);
  });

  test("a dropped final frame retries on drain, never before it", async () => {
    const { viewer, host, relay } = await connected();
    viewer.setSendResult(0);
    host.onmessage?.({ data: new Uint8Array([1]) });
    viewer.setSendResult(1);
    host.onmessage?.({ data: new Uint8Array([2]) });
    expect(viewer.sent).toEqual([]);
    relay.websocketHandler.drain?.(viewer.ws);
    expect(viewer.sent).toEqual([new Uint8Array([2])]);
  });

  test("retained frames and controls keep their arrival order across replacement and drain", async () => {
    const { viewer, host, relay } = await connected({ buffered: 256 * 1024 - 1 });
    viewer.setSendResult(-1);
    host.onmessage?.({ data: new Uint8Array([1]) });
    host.onmessage?.({ data: new Uint8Array([2]) });
    host.onmessage?.({ data: "before newest" });
    host.onmessage?.({ data: new Uint8Array([3]) });
    host.onmessage?.({ data: "after newest" });
    viewer.setBuffered(0);
    viewer.setSendResult(0);
    relay.websocketHandler.drain?.(viewer.ws);
    expect(viewer.sent).toEqual([new Uint8Array([1])]);
    viewer.setSendResult(1);
    relay.websocketHandler.drain?.(viewer.ws);
    expect(viewer.sent).toEqual([new Uint8Array([1]), "before newest", new Uint8Array([3]), "after newest"]);
  });

  test("close clears pending frames and controls even if drain follows", async () => {
    const { viewer, host, relay, upgrades } = await connected({ buffered: 256 * 1024 });
    host.onmessage?.({ data: new Uint8Array([1]) });
    host.onmessage?.({ data: "control" });
    relay.websocketHandler.close?.(viewer.ws, 1000, "");
    viewer.setBuffered(0);
    relay.websocketHandler.drain?.(viewer.ws);
    expect(viewer.sent).toEqual([]);
    expect(upgrades[0]?.data.outgoing).toEqual([]);
  });

  test("control retention is capped at 64 KiB and overflow closes instead of dropping controls", async () => {
    const { viewer, host, relay, upgrades } = await connected({ buffered: 256 * 1024 });
    const control = "é".repeat(32 * 1024);
    host.onmessage?.({ data: control });
    host.onmessage?.({ data: new Uint8Array([1]) });
    expect(upgrades[0]?.data.controlBytes).toBe(64 * 1024);
    host.onmessage?.({ data: "overflow" });
    // 1013 "try again later": the app reconnects with backoff instead of restarting the browser.
    expect(viewer.closes).toEqual([{ code: 1013, reason: "too slow" }]);
    expect(upgrades[0]?.data.outgoing).toEqual([]);
    relay.websocketHandler.close?.(viewer.ws, 1000, "");
  });

  test("a control larger than the retention cap still reaches a viewer that keeps up", async () => {
    const { viewer, host, relay, upgrades } = await connected();
    const longAddress = JSON.stringify({
      type: "navigated",
      tab_id: "t",
      url: `https://x.test/#${"a".repeat(100 * 1024)}`,
      title: "",
    });
    host.onmessage?.({ data: longAddress });
    expect(viewer.sent).toEqual([longAddress]);
    expect(viewer.closes).toEqual([]);
    expect(upgrades[0]?.data.controlBytes).toBe(0);
    relay.websocketHandler.close?.(viewer.ws, 1000, "");
  });

  test("the newest frame dropped while behind is sent once the viewer drains, and only once", async () => {
    const { viewer, host, relay } = await connected({ buffered: 10 * 1024 * 1024 });
    host.open();
    host.onmessage?.({ data: new Uint8Array([1]).buffer });
    host.onmessage?.({ data: new Uint8Array([2]).buffer });
    relay.websocketHandler.drain?.(viewer.ws);
    expect(viewer.sent).toEqual([]);
    viewer.setBuffered(0);
    relay.websocketHandler.drain?.(viewer.ws);
    relay.websocketHandler.drain?.(viewer.ws);
    expect(viewer.sent).toEqual([new Uint8Array([2])]);
  });

  test("a host close code in the 4000 range reaches the viewer; anything else is host gone", async () => {
    const first = await connected();
    first.host.onclose?.({ code: BROWSER_STREAM_CLOSE.unauthorized });
    expect(first.viewer.closes).toEqual([{ code: BROWSER_STREAM_CLOSE.unauthorized, reason: undefined }]);
    const second = await connected();
    second.host.onclose?.({ code: 1006 });
    expect(second.viewer.closes[0]?.code).toBe(BROWSER_STREAM_CLOSE.hostGone);
  });

  test("closing the viewer closes the host leg and ends the viewer's activity", async () => {
    const { viewer, host, relay, events } = await connected();
    relay.websocketHandler.close?.(viewer.ws, 1000, "");
    expect(host.closedWith).toBe(1000);
    expect(events).toEqual(["attach", "detach"]);
    expect(relay.size).toBe(0);
  });

  test("a draining worker closes every stream with 4001 server_restart", async () => {
    const { viewer, relay } = await connected();
    relay.closeAll();
    expect(viewer.closes).toEqual([{ code: 4001, reason: "server_restart" }]);
    relay.websocketHandler.close?.(viewer.ws, 4001, "server_restart");
  });
});
