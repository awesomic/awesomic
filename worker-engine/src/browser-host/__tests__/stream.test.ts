import { describe, expect, spyOn, test } from "bun:test";
import { BROWSER_STREAM_CLOSE, decodeBrowserFrame } from "@/shared/browser-contract.ts";
import type { CdpClient } from "../cdp.ts";
import { MAX_REFUSED_FRAMES, VIEWER_BACKLOG_BYTES } from "../pacer.ts";
import { startHostServer } from "../server.ts";
import { type StreamTimers, TabStream, Viewer, type ViewerSocket } from "../stream.ts";

function fakeCdp() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const cdp = {
    send: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      return {};
    },
  } as unknown as CdpClient;
  return { cdp, calls };
}

function fakeSocket(backlog = () => 0) {
  const binary: Uint8Array[] = [];
  const text: string[] = [];
  const closed: number[] = [];
  const socket: ViewerSocket = {
    sendBinary: (bytes) => binary.push(bytes),
    sendText: (t) => text.push(t),
    bufferedAmount: backlog,
    close: (code) => closed.push(code),
  };
  return { socket, binary, text, closed };
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64");
const frame = (sessionId: number) => ({
  data: JPEG,
  sessionId,
  metadata: { deviceWidth: 1280, deviceHeight: 800, timestamp: 1 },
});
/** Lets the CDP promise chains (stop → start → bring to front) settle. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A clock and one-shot timers the test advances by hand, so frame pacing never races real time. */
function fakeClock(start = 1_000) {
  let now = start;
  let nextHandle = 1;
  const due: Array<{ at: number; fn: () => void; handle: number }> = [];
  const timers: StreamTimers = {
    set: (fn, ms) => {
      const handle = nextHandle++;
      due.push({ at: now + ms, fn, handle });
      return handle;
    },
    clear: (handle) => {
      const index = due.findIndex((timer) => timer.handle === handle);
      if (index !== -1) due.splice(index, 1);
    },
  };
  return {
    now: () => now,
    timers,
    advance(ms: number) {
      now += ms;
      for (;;) {
        due.sort((a, b) => a.at - b.at);
        const next = due[0];
        if (!next || next.at > now) return;
        due.shift();
        next.fn();
      }
    },
  };
}

describe("tab stream", () => {
  test("a visible viewer starts the screencast at its budget; none stops it", async () => {
    const { cdp, calls } = fakeCdp();
    const stream = new TabStream(cdp, "S");
    const viewer = new Viewer(fakeSocket().socket);
    stream.add(viewer);
    await flush();
    const start = calls.find((c) => c.method === "Page.startScreencast");
    expect(start?.params).toMatchObject({ format: "jpeg", quality: 50, maxWidth: 1280, maxHeight: 800 });
    stream.setVisible(viewer, false);
    await flush();
    expect(calls.at(-1)?.method).toBe("Page.stopScreencast");
  });

  test("frames go out as binary with the contract header, then are acked", () => {
    const { cdp, calls } = fakeCdp();
    const clock = fakeClock();
    const stream = new TabStream(cdp, "S", clock.now, clock.timers);
    const sock = fakeSocket();
    stream.add(new Viewer(sock.socket));
    stream.onFrame(frame(1));
    expect(sock.binary).toHaveLength(0);
    clock.advance(0);
    const decoded = decodeBrowserFrame(sock.binary[0] ?? new Uint8Array());
    expect(decoded?.header).toMatchObject({ seq: 0, width: 1280, height: 800, ts: 1000 });
    expect(decoded?.jpeg[0]).toBe(0xff);
    expect(calls.some((c) => c.method === "Page.screencastFrameAck" && c.params.sessionId === 1)).toBe(true);
  });

  test("every capture is acked on arrival while the newest frame goes out at 72 fps", async () => {
    const { cdp, calls } = fakeCdp();
    const clock = fakeClock();
    const stream = new TabStream(cdp, "S", clock.now, clock.timers);
    const sock = fakeSocket();
    stream.add(new Viewer(sock.socket));
    const acks = () => calls.filter((c) => c.method === "Page.screencastFrameAck").map((c) => c.params.sessionId);
    stream.onFrame(frame(1));
    clock.advance(0);
    await flush();
    expect(acks()).toEqual([1]);
    expect(sock.binary).toHaveLength(1);
    clock.advance(5);
    stream.onFrame(frame(2));
    stream.onFrame(frame(3));
    expect(acks()).toEqual([1, 2, 3]);
    clock.advance(5);
    expect(sock.binary).toHaveLength(1);
    clock.advance(4);
    expect(sock.binary).toHaveLength(2);
    expect(decodeBrowserFrame(sock.binary[1] ?? new Uint8Array())?.header.seq).toBe(2);
    await flush();
    // Motion stopped: no frame is resent, and acks stayed one per frame.
    clock.advance(500);
    expect(sock.binary).toHaveLength(2);
    expect(acks()).toEqual([1, 2, 3]);
  });

  test("a steady 120 Hz source is delivered at 72 fps without drift", () => {
    const { cdp } = fakeCdp();
    const clock = fakeClock();
    const stream = new TabStream(cdp, "S", clock.now, clock.timers);
    const sock = fakeSocket();
    stream.add(new Viewer(sock.socket));
    for (let i = 0; i < 1_200; i += 1) {
      stream.onFrame(frame(i));
      clock.advance(1_000 / 120);
    }
    expect(sock.binary.length).toBeGreaterThanOrEqual(71 * 10);
    expect(sock.binary.length).toBeLessThanOrEqual(72 * 10 + 1);
  });

  test("desktop, phone and a congested desktop viewer are each paced independently", () => {
    const { cdp } = fakeCdp();
    const clock = fakeClock();
    const stream = new TabStream(cdp, "S", clock.now, clock.timers);
    const desk = fakeSocket();
    const phoneSock = fakeSocket();
    let backlog = 0;
    const slow = fakeSocket(() => backlog);
    stream.add(new Viewer(desk.socket));
    const phone = new Viewer(phoneSock.socket);
    phone.kind = "phone";
    stream.add(phone);
    const slowViewer = new Viewer(slow.socket);
    stream.add(slowViewer);
    backlog = VIEWER_BACKLOG_BYTES + 1;
    for (let i = 0; i < 1_200; i += 1) {
      stream.onFrame(frame(i));
      clock.advance(1_000 / 120);
      if (i === 600) backlog = 0;
    }
    expect(desk.binary.length).toBeGreaterThanOrEqual(710);
    expect(phoneSock.binary.length).toBeGreaterThanOrEqual(710);
    expect(phoneSock.binary.length).toBeLessThanOrEqual(721);
    expect(slowViewer.ladder.step).toBeGreaterThan(0);
    expect(slow.binary.length).toBeLessThan(desk.binary.length);
  });

  test("a backlogged viewer skips frames, gets the newest on drain, and is dropped after 90 refusals", () => {
    const { cdp } = fakeCdp();
    const clock = fakeClock();
    const stream = new TabStream(cdp, "S", clock.now, clock.timers);
    let backlog = VIEWER_BACKLOG_BYTES + 1;
    const sock = fakeSocket(() => backlog);
    const viewer = new Viewer(sock.socket);
    stream.add(viewer);
    stream.onFrame(frame(1));
    clock.advance(0);
    expect(sock.binary).toHaveLength(0);
    backlog = 0;
    stream.drained(viewer);
    clock.advance(17);
    expect(sock.binary).toHaveLength(1);
    backlog = VIEWER_BACKLOG_BYTES + 1;
    for (let i = 0; i < MAX_REFUSED_FRAMES; i += 1) {
      stream.onFrame(frame(i + 2));
      clock.advance(34);
    }
    expect(sock.closed).toEqual([BROWSER_STREAM_CLOSE.hostGone]);
    expect(stream.viewers.size).toBe(0);
  });

  test("closing a dropped tab says tabNotFound; a stopped browser says hostGone", () => {
    const { cdp } = fakeCdp();
    const tab = new TabStream(cdp, "S");
    const tabSock = fakeSocket();
    tab.add(new Viewer(tabSock.socket));
    tab.close();
    expect(tabSock.closed).toEqual([BROWSER_STREAM_CLOSE.tabNotFound]);
    const whole = new TabStream(cdp, "S2");
    const wholeSock = fakeSocket();
    whole.add(new Viewer(wholeSock.socket));
    whole.close(BROWSER_STREAM_CLOSE.hostGone, "browser stopped");
    expect(wholeSock.closed).toEqual([BROWSER_STREAM_CLOSE.hostGone]);
  });

  test("a frame held when the stream closes is never sent", () => {
    const { cdp } = fakeCdp();
    const clock = fakeClock();
    const stream = new TabStream(cdp, "S", clock.now, clock.timers);
    const sock = fakeSocket();
    stream.add(new Viewer(sock.socket));
    stream.onFrame(frame(1));
    clock.advance(0);
    clock.advance(5);
    stream.onFrame(frame(2));
    stream.close();
    clock.advance(100);
    expect(sock.binary).toHaveLength(1);
  });

  test("a phone viewer gets mobile metrics at device scale 1", async () => {
    const { cdp, calls } = fakeCdp();
    const stream = new TabStream(cdp, "S");
    stream.add(new Viewer(fakeSocket().socket));
    const phone = new Viewer(fakeSocket().socket);
    stream.add(phone);
    await stream.setViewport(phone, { width: 390, height: 844, dpr: 3, kind: "phone" });
    await flush();
    expect(calls.find((c) => c.method === "Emulation.setDeviceMetricsOverride")?.params).toEqual({
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    expect(calls.filter((c) => c.method === "Page.startScreencast").at(-1)?.params).toMatchObject({ quality: 50 });
  });

  test("sustained downstream slow halves delivery pacing even when the host socket is clear", () => {
    const { cdp } = fakeCdp();
    const clock = fakeClock();
    const stream = new TabStream(cdp, "S", clock.now, clock.timers);
    const sock = fakeSocket();
    const viewer = new Viewer(sock.socket);
    stream.add(viewer);
    for (let i = 0; i < 3; i++) {
      stream.reportSlow(viewer, 800);
      clock.advance(1000);
    }
    expect(viewer.ladder.step).toBe(3);
    for (let i = 0; i < 144; i++) {
      stream.onFrame(frame(i));
      clock.advance(1000 / 144);
    }
    expect(sock.binary.length).toBeGreaterThanOrEqual(35);
    expect(sock.binary.length).toBeLessThanOrEqual(37);
    stream.close();
  });

  test("downstream slow changes pacing on a clear host socket; jitter and rapid reports stay guarded", async () => {
    const { cdp, calls } = fakeCdp();
    const clock = fakeClock();
    const stream = new TabStream(cdp, "S", clock.now, clock.timers);
    const sock = fakeSocket();
    const viewer = new Viewer(sock.socket);
    stream.add(viewer);
    for (const behind of [100, 399, Number.NaN, Number.POSITIVE_INFINITY]) stream.reportSlow(viewer, behind);
    await flush();
    expect(viewer.ladder.step).toBe(0);
    expect(sock.text).toHaveLength(0);
    stream.reportSlow(viewer, 800);
    await flush();
    expect(viewer.ladder.step).toBe(1);
    stream.reportSlow(viewer, 800);
    expect(viewer.ladder.step).toBe(1);
    expect(sock.text).toContain(JSON.stringify({ type: "degraded", value: true }));
    expect(calls.filter((c) => c.method === "Page.startScreencast").at(-1)?.params).toMatchObject({ quality: 35 });
  });

  test("screencast restarts run one at a time and the newest setting wins", async () => {
    const calls: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const cdp = {
      send: async (method: string) => {
        calls.push(method);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => setImmediate(resolve));
        inFlight -= 1;
        return {};
      },
    } as unknown as CdpClient;
    const stream = new TabStream(cdp, "S");
    const viewer = new Viewer(fakeSocket().socket);
    stream.add(viewer);
    stream.setVisible(viewer, false);
    stream.setVisible(viewer, true);
    stream.setVisible(viewer, false);
    for (let i = 0; i < 20; i += 1) await flush();
    expect(maxInFlight).toBe(1);
    expect(calls.filter((m) => m === "Page.startScreencast").length).toBeLessThanOrEqual(1);
    expect(calls.at(-1)).toBe("Page.stopScreencast");
  });
});

test("144 captures/s: every capture is acked, conversions stay at 72 Hz", async () => {
  const { cdp, calls } = fakeCdp();
  const clock = fakeClock();
  const stream = new TabStream(cdp, "S", clock.now, clock.timers);
  const a = fakeSocket();
  const b = fakeSocket();
  const viewer = new Viewer(a.socket);
  stream.add(viewer);
  stream.add(new Viewer(b.socket));
  const decode = spyOn(Buffer, "from");
  let conversions = 0;
  try {
    for (let i = 0; i < 144; i++) {
      stream.onFrame(frame(i));
      clock.advance(1000 / 144);
      await flush();
    }
    conversions = decode.mock.calls.filter((args) => (args as readonly unknown[])[1] === "base64").length;
  } finally {
    decode.mockRestore();
  }
  expect(conversions).toBeGreaterThanOrEqual(71);
  expect(conversions).toBeLessThanOrEqual(73);
  const acks = calls.filter((c) => c.method === "Page.screencastFrameAck");
  expect(acks.length).toBe(144);
  expect(viewer.ladder.step).toBe(0);
  expect(a.binary.length).toBe(b.binary.length);
  expect(a.binary[0]).toBe(b.binary[0]);
});

test("backpressure holds one accepted frame and only the latest pending capture", () => {
  const { cdp } = fakeCdp();
  const clock = fakeClock();
  const stream = new TabStream(cdp, "S", clock.now, clock.timers);
  const sent: Uint8Array[] = [];
  const slow = fakeSocket();
  slow.socket.sendBinary = (bytes) => {
    sent.push(bytes);
    return -1;
  };
  const viewer = new Viewer(slow.socket);
  const healthy = fakeSocket();
  stream.add(viewer);
  stream.add(new Viewer(healthy.socket));
  for (let i = 0; i < 144; i++) {
    stream.onFrame(frame(i));
    clock.advance(1000 / 144);
  }
  expect(sent).toHaveLength(1);
  expect(healthy.binary.length).toBeGreaterThanOrEqual(71);
  expect(viewer.ladder.step).toBe(0);
  stream.drained(viewer);
  clock.advance(14);
  expect(sent).toHaveLength(2);
  expect(decodeBrowserFrame(sent[1] ?? new Uint8Array())?.header.seq).toBe(143);
});

test("a dropped send retries the final capture without degrading; hidden viewers never convert", () => {
  const { cdp } = fakeCdp();
  const clock = fakeClock();
  const stream = new TabStream(cdp, "S", clock.now, clock.timers);
  const sock = fakeSocket();
  const viewer = new Viewer(sock.socket);
  let accepted = false;
  sock.socket.sendBinary = (bytes) => {
    if (!accepted) return 0;
    sock.binary.push(bytes);
    return bytes.byteLength;
  };
  stream.add(viewer);
  stream.onFrame(frame(1));
  clock.advance(0);
  expect(viewer.sentSeq).toBe(-1);
  accepted = true;
  clock.advance(14);
  expect(sock.binary).toHaveLength(1);
  expect(viewer.ladder.step).toBe(0);
  stream.setVisible(viewer, false);
  const decode = spyOn(Buffer, "from");
  try {
    for (let i = 0; i < 144; i++) {
      stream.onFrame(frame(i + 2));
      clock.advance(1000 / 144);
    }
    expect(decode.mock.calls.filter((args) => (args as readonly unknown[])[1] === "base64")).toHaveLength(0);
  } finally {
    decode.mockRestore();
  }
});

// Inspect the actual server options without opening a listener.
test("host JPEG frame server disables websocket compression", () => {
  let compression: unknown;
  const serve = spyOn(Bun, "serve").mockImplementation(((options: { websocket: { perMessageDeflate?: unknown } }) => {
    compression = options.websocket.perMessageDeflate;
    return {};
  }) as unknown as typeof Bun.serve);
  try {
    startHostServer({
      host: {} as Parameters<typeof startHostServer>[0]["host"],
      key: new Uint8Array(32),
      projectId: "11111111-1111-4111-8111-111111111111",
      hostSessionId: "compression-test",
      port: 0,
    });
    expect(compression).toBe(false);
  } finally {
    serve.mockRestore();
  }
});

test("every capture is acked exactly once, so Chrome never leaks an in-flight slot", async () => {
  const { cdp, calls } = fakeCdp();
  const clock = fakeClock();
  const stream = new TabStream(cdp, "S", clock.now, clock.timers);
  stream.add(new Viewer(fakeSocket().socket));
  // Chrome reuses one screencast session id for every frame and only counts acks.
  for (let i = 0; i < 30; i++) {
    stream.onFrame(frame(7));
    if (i % 3 === 0) stream.onFrame(frame(7));
    clock.advance(4);
    await flush();
  }
  for (let i = 0; i < 40; i++) {
    clock.advance(20);
    await flush();
  }
  const acks = calls.filter((c) => c.method === "Page.screencastFrameAck");
  expect(acks).toHaveLength(40);
  expect(acks.every((c) => c.params.sessionId === 7)).toBe(true);
});

test("close forgets owed acks and sends none afterwards", async () => {
  const { cdp, calls } = fakeCdp();
  const clock = fakeClock();
  const stream = new TabStream(cdp, "S", clock.now, clock.timers);
  stream.add(new Viewer(fakeSocket().socket));
  for (let i = 0; i < 3; i++) stream.onFrame(frame(1));
  await flush();
  stream.close();
  const before = calls.filter((c) => c.method === "Page.screencastFrameAck").length;
  for (let i = 0; i < 10; i++) {
    clock.advance(20);
    await flush();
  }
  expect(calls.filter((c) => c.method === "Page.screencastFrameAck")).toHaveLength(before);
});
