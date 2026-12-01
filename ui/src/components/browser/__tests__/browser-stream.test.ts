import { describe, expect, test } from "bun:test";
import { BROWSER_STREAM_CLOSE, decodeBrowserFrame, encodeBrowserFrame } from "../../../lib/browser-contract";
import {
  browserStreamUrl,
  decodedFrameSize,
  decodeJpegFrame,
  FrameDecodeQueue,
  FrameLagMeter,
  isSilentRetryClose,
  parseHostMessage,
  SLOW_FRAME_MS,
  SLOW_REPORT_INTERVAL_MS,
  StreamTelemetry,
  streamTelemetry,
} from "../browser-stream";

const P = "11111111-1111-4111-8111-111111111111";
const T = "22222222-2222-4222-8222-222222222222";

describe("stream URL", () => {
  test("a relative API base follows the page's origin and scheme", () => {
    expect(browserStreamUrl(P, T, "https://studio.example.com/tasks/x", "/api", "tok en")).toBe(
      `wss://studio.example.com/api/projects/${P}/browser/tabs/${T}/stream?access_token=tok+en`,
    );
    expect(browserStreamUrl(P, T, "http://localhost:5173/", "/api", null)).toBe(
      `ws://localhost:5173/api/projects/${P}/browser/tabs/${T}/stream`,
    );
  });

  test("an absolute API base keeps its own origin", () => {
    expect(browserStreamUrl(P, T, "http://localhost:5173/", "https://api.example.com/api/", null)).toBe(
      `wss://api.example.com/api/projects/${P}/browser/tabs/${T}/stream`,
    );
  });
});

describe("frames", () => {
  test("decode the contract's 16-byte header and keep the JPEG bytes", () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 1, 2, 3]);
    const encoded = encodeBrowserFrame({ seq: 7, width: 1280, height: 800, ts: 1_700_000_000_123.5 }, jpeg);
    const decoded = decodeBrowserFrame(encoded.buffer as ArrayBuffer);
    expect(decoded?.header).toEqual({ seq: 7, width: 1280, height: 800, ts: 1_700_000_000_123.5 });
    expect(Array.from(decoded?.jpeg ?? [])).toEqual([0xff, 0xd8, 1, 2, 3]);
    expect(decodeBrowserFrame(new Uint8Array(16))).toBeNull();
  });

  test("lag is measured against the fastest frame, so clock skew does not matter", () => {
    const meter = new FrameLagMeter();
    const skew = 5_000;
    expect(meter.sample(1_000, 1_000 + skew + 40)).toBeNull();
    expect(meter.sample(2_000, 2_000 + skew + 40 + SLOW_FRAME_MS)).toBeNull();
    expect(meter.sample(3_000, 3_000 + skew + 40 + SLOW_FRAME_MS + 60)).toBe(SLOW_FRAME_MS + 60);
    // Reported at most every two seconds.
    expect(meter.sample(3_500, 3_500 + skew + 40 + 900)).toBeNull();
    expect(meter.sample(6_000, 6_000 + skew + 40 + 900 + SLOW_REPORT_INTERVAL_MS)).toBe(900 + SLOW_REPORT_INTERVAL_MS);
  });

  test("a replayed old frame first on a fresh meter is the baseline, not lag", () => {
    const meter = new FrameLagMeter();
    expect(meter.sample(1_000, 61_000)).toBeNull();
    expect(meter.sample(61_000, 61_040)).toBeNull();
    expect(meter.sample(62_000, 62_050)).toBeNull();
  });
});

describe("host messages", () => {
  test("known types pass, anything else is dropped", () => {
    expect(parseHostMessage('{"type":"degraded","value":true}')).toEqual({ type: "degraded", value: true });
    expect(parseHostMessage('{"type":"eval","code":"x"}')).toBeNull();
    expect(parseHostMessage("not json")).toBeNull();
    expect(parseHostMessage("[]")).toBeNull();
    expect(parseHostMessage('{"type":"toString"}')).toBeNull();
  });

  test("the host's blocked-address message reaches the tab", () => {
    expect(parseHostMessage('{"type":"blocked","host":"api.stripe.com"}')).toEqual({
      type: "blocked",
      host: "api.stripe.com",
    });
  });

  test("only a server restart reconnects silently", () => {
    expect(isSilentRetryClose(BROWSER_STREAM_CLOSE.serverRestart)).toBe(true);
    expect(isSilentRetryClose(1006)).toBe(false);
    expect(isSilentRetryClose(BROWSER_STREAM_CLOSE.tabNotFound)).toBe(false);
  });
});

describe("stream telemetry", () => {
  test("one telemetry object per tab, published on the global for the benchmark and DevTools", () => {
    expect(streamTelemetry("a")).toBe(streamTelemetry("a"));
    expect(streamTelemetry("a")).not.toBe(streamTelemetry("b"));
    const published = (globalThis as { __browserStreamStats?: Record<string, StreamTelemetry> }).__browserStreamStats;
    expect(published?.a).toBe(streamTelemetry("a"));
    expect(streamTelemetry("a").snapshot().counts).toEqual({ received: 0, decoded: 0, drawn: 0 });
  });
});

describe("decoded frame size", () => {
  test("a VideoFrame reports its display size, an ImageBitmap its own size", () => {
    expect(decodedFrameSize({ displayWidth: 960, displayHeight: 600 } as VideoFrame)).toEqual({
      width: 960,
      height: 600,
    });
    expect(decodedFrameSize({ width: 1280, height: 800 } as ImageBitmap)).toEqual({ width: 1280, height: 800 });
  });
});

describe("bounded presentation queue", () => {
  function harness() {
    let now = 0;
    let id = 0;
    const ticks = new Map<number, FrameRequestCallback>();
    const pending: { resolve: () => void; closes: number }[] = [];
    const painted: number[] = [];
    const telemetry = new StreamTelemetry();
    const queue = new FrameDecodeQueue(
      // The fake JPEG's one byte is its seq, so a painted bitmap names its frame.
      (jpeg) =>
        new Promise<ImageBitmap>((resolve) => {
          const seq = jpeg[0] ?? -1;
          const item = {
            closes: 0,
            resolve: () => resolve({ seq, close: () => item.closes++ } as unknown as ImageBitmap),
          };
          pending.push(item);
        }),
      (bitmap) => painted.push((bitmap as unknown as { seq: number }).seq),
      telemetry,
      {
        now: () => now,
        raf: (cb) => {
          ticks.set(++id, cb);
          return id;
        },
        cancel: (key) => {
          ticks.delete(key);
        },
      },
    );
    const push = (seq: number) => queue.push({ seq, jpeg: new Uint8Array([seq]) });
    const settle = async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    };
    const tick = (time: number) => {
      now = time;
      const callbacks = [...ticks.values()];
      ticks.clear();
      for (const cb of callbacks) cb(now);
    };
    const at = (time: number) => {
      now = time;
    };
    return { queue, telemetry, pending, painted, push, settle, tick, at };
  }

  test("four arrivals paint in order, one per animation frame, and every bitmap is closed", async () => {
    const h = harness();
    h.push(1);
    h.push(2);
    h.push(3);
    h.pending[1]?.resolve();
    await h.settle();
    h.tick(1);
    expect(h.painted).toEqual([]);
    h.pending[0]?.resolve();
    await h.settle();
    h.tick(2);
    h.push(4);
    h.pending[2]?.resolve();
    h.pending[3]?.resolve();
    await h.settle();
    h.tick(8);
    h.tick(16);
    h.tick(24);
    expect(h.painted).toEqual([1, 2, 3, 4]);
    expect(h.pending.map((p) => p.closes)).toEqual([1, 1, 1, 1]);
    expect(h.telemetry.counts.drawn).toBe(4);
    expect(h.telemetry.counts.decoded).toBe(4);
  });

  test("overflow sheds the frame still waiting to decode and keeps the newest", async () => {
    const h = harness();
    h.push(1);
    h.push(2);
    h.push(3); // Waits: two decodes are already running.
    h.push(4);
    expect(h.telemetry.counters.queueOverflowDiscards).toBe(1);
    for (let round = 0; round < 3; round++) {
      for (const p of h.pending) p.resolve();
      await h.settle();
    }
    h.tick(8);
    h.tick(16);
    h.tick(24);
    expect(h.painted).toEqual([1, 2, 4]);
    expect(h.pending).toHaveLength(3);
    expect(h.pending.every((p) => p.closes === 1)).toBe(true);
  });

  test("an old frame is skipped once a newer one is ready, never the newest itself", async () => {
    const h = harness();
    h.push(1);
    h.push(2);
    h.pending[0]?.resolve();
    h.pending[1]?.resolve();
    await h.settle();
    h.tick(31);
    expect(h.painted).toEqual([2]);
    expect(h.telemetry.counters.queueAgeDiscards).toBe(1);
    expect(h.pending.map((p) => p.closes)).toEqual([1, 1]);
  });

  test("the last frame of a burst paints however late its turn comes", async () => {
    const h = harness();
    h.push(1);
    h.push(2);
    h.pending[0]?.resolve();
    h.pending[1]?.resolve();
    await h.settle();
    h.tick(16);
    expect(h.painted).toEqual([1]);
    // The page went still: frame 2 is the newest there is, so age never drops it.
    h.tick(500);
    expect(h.painted).toEqual([1, 2]);
  });

  test("a decode slower than the age cap still paints while frames keep coming", async () => {
    const h = harness();
    for (let seq = 1; seq <= 6; seq++) {
      h.at(seq * 14);
      h.push(seq);
    }
    // Nothing decoded yet: every frame is past 30 ms but none has a ready successor.
    h.pending[0]?.resolve();
    await h.settle();
    h.tick(120);
    expect(h.painted.length).toBe(1);
  });

  test("a replayed or late frame is ignored; reset accepts seq zero again", async () => {
    const h = harness();
    h.push(8);
    h.push(8);
    h.push(7);
    expect(h.pending).toHaveLength(1);
    h.queue.reset();
    h.pending[0]?.resolve();
    await h.settle();
    h.tick(8);
    expect(h.painted).toEqual([]);
    expect(h.pending[0]?.closes).toBe(1);
    h.push(0);
    h.pending[1]?.resolve();
    await h.settle();
    h.tick(16);
    expect(h.painted).toEqual([0]);
  });
});

describe("JPEG decoder", () => {
  test("falls back to createImageBitmap when ImageDecoder is unavailable", async () => {
    const globals = globalThis as typeof globalThis & { ImageDecoder?: unknown; createImageBitmap?: unknown };
    const previousDecoder = globals.ImageDecoder;
    const previousBitmap = globals.createImageBitmap;
    const bitmap = { close() {} } as ImageBitmap;
    globals.ImageDecoder = undefined;
    globals.createImageBitmap = async () => bitmap;
    try {
      expect(await decodeJpegFrame(new Uint8Array([1]))).toBe(bitmap);
    } finally {
      globals.ImageDecoder = previousDecoder;
      globals.createImageBitmap = previousBitmap;
    }
  });

  test("falls back when ImageDecoder rejects and closes the decoder", async () => {
    const globals = globalThis as typeof globalThis & { ImageDecoder?: unknown; createImageBitmap?: unknown };
    const previousDecoder = globals.ImageDecoder;
    const previousBitmap = globals.createImageBitmap;
    let closed = false;
    const bitmap = { close() {} } as ImageBitmap;
    globals.ImageDecoder = class {
      async decode() {
        throw new Error("unsupported jpeg");
      }
      close() {
        closed = true;
      }
    };
    globals.createImageBitmap = async () => bitmap;
    try {
      expect(await decodeJpegFrame(new Uint8Array([1]))).toBe(bitmap);
      expect(closed).toBe(true);
    } finally {
      globals.ImageDecoder = previousDecoder;
      globals.createImageBitmap = previousBitmap;
    }
  });

  test("closes an ImageDecoder after a successful VideoFrame decode", async () => {
    const globals = globalThis as typeof globalThis & { ImageDecoder?: unknown };
    const previousDecoder = globals.ImageDecoder;
    let closed = false;
    const image = { close() {} } as unknown as VideoFrame;
    globals.ImageDecoder = class {
      async decode() {
        return { image };
      }
      close() {
        closed = true;
      }
    };
    try {
      expect(await decodeJpegFrame(new Uint8Array([1]))).toBe(image);
      expect(closed).toBe(true);
    } finally {
      globals.ImageDecoder = previousDecoder;
    }
  });
});
