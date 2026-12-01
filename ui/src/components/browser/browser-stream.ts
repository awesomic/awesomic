import {
  BROWSER_STREAM_CLOSE,
  type BrowserFrameHeader,
  type BrowserHostMessage,
  type BrowserViewerMessage,
  decodeBrowserFrame,
} from "../../lib/browser-contract";
import { STORAGE_KEYS } from "../../lib/storage-keys";

/**
 * The live page stream for one browser tab: a WebSocket on the API origin that
 * carries JPEG frames down (binary) and input up (JSON text). Auth matches the
 * project event stream: the session cookie travels with the upgrade, and the
 * bearer token rides as `access_token` because a WebSocket cannot set headers.
 */

const API_BASE = import.meta.env.VITE_API_URL || "/api";

/** The stream's `ws:`/`wss:` URL, derived from the same API base the REST client and SSE use. */
export function browserStreamUrl(
  projectId: string,
  tabId: string,
  pageHref: string,
  apiBase: string = API_BASE,
  token: string | null = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEYS.authToken) : null,
): string {
  const base = new URL(apiBase.endsWith("/") ? apiBase : `${apiBase}/`, pageHref);
  const url = new URL(
    `projects/${encodeURIComponent(projectId)}/browser/tabs/${encodeURIComponent(tabId)}/stream`,
    base,
  );
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (token) url.searchParams.set("access_token", token);
  return url.href;
}

// A record, not a list: a host message type added to the contract fails to compile here until it is admitted.
const HOST_MESSAGE_TYPES: Record<BrowserHostMessage["type"], true> = {
  tab: true,
  navigated: true,
  dialog: true,
  download_blocked: true,
  file_chooser: true,
  degraded: true,
  crashed: true,
  blocked: true,
  closed: true,
};

/** A text message from the host, or null for anything this app does not know. */
export function parseHostMessage(raw: string): BrowserHostMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const type = (value as { type?: unknown }).type;
  if (typeof type !== "string" || !Object.hasOwn(HOST_MESSAGE_TYPES, type)) return null;
  return value as BrowserHostMessage;
}

/** Frames this far behind real time mean the connection cannot keep up. */
export const SLOW_FRAME_MS = 400;
/** The viewer says "slow" at most this often. */
export const SLOW_REPORT_INTERVAL_MS = 2_000;

/**
 * How far behind each frame arrives. The host's clock and ours differ, so the
 * fastest frame seen so far is the baseline and lag is measured against it.
 */
export class FrameLagMeter {
  private baseline = Number.POSITIVE_INFINITY;
  private lastReportAt = Number.NEGATIVE_INFINITY;

  /** Returns how many ms to report as `slow`, or null when the frame is on time (or a report was just sent). */
  sample(captureTs: number, now: number): number | null {
    const transit = now - captureTs;
    if (transit < this.baseline) this.baseline = transit;
    const behind = transit - this.baseline;
    if (behind <= SLOW_FRAME_MS || now - this.lastReportAt < SLOW_REPORT_INTERVAL_MS) return null;
    this.lastReportAt = now;
    return Math.round(behind);
  }
}

/** Close codes that mean "try again now", without telling the person. */
export function isSilentRetryClose(code: number): boolean {
  return code === BROWSER_STREAM_CLOSE.serverRestart;
}

interface BrowserStreamHandlers {
  onOpen: () => void;
  onFrame: (header: BrowserFrameHeader, jpeg: Uint8Array) => void;
  onMessage: (message: BrowserHostMessage) => void;
  onClose: (code: number) => void;
}

/** One WebSocket connection; reconnecting is the caller's decision. */
export class BrowserStream {
  private socket: WebSocket | null = null;
  private closedByUs = false;

  private readonly url: string;
  private readonly handlers: BrowserStreamHandlers;

  constructor(url: string, handlers: BrowserStreamHandlers) {
    this.url = url;
    this.handlers = handlers;
  }

  connect(): void {
    const socket = new WebSocket(this.url);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onopen = () => this.handlers.onOpen();
    socket.onmessage = (event: MessageEvent) => {
      if (typeof event.data === "string") {
        const message = parseHostMessage(event.data);
        if (message) this.handlers.onMessage(message);
        return;
      }
      if (event.data instanceof ArrayBuffer) {
        const frame = decodeBrowserFrame(event.data);
        if (frame) this.handlers.onFrame(frame.header, frame.jpeg);
      }
    };
    socket.onclose = (event: CloseEvent) => {
      if (this.socket === socket) this.socket = null;
      if (!this.closedByUs) this.handlers.onClose(event.code);
    };
  }

  get open(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  send(message: BrowserViewerMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  close(): void {
    this.closedByUs = true;
    this.socket?.close(1000);
    this.socket = null;
  }
}

export type DecodedFrame = ImageBitmap | VideoFrame;

/** A decoded frame's own pixel size; the JPEG can be smaller than the page (degraded scale or pixel cap). */
export function decodedFrameSize(frame: DecodedFrame): { width: number; height: number } {
  return "displayWidth" in frame
    ? { width: frame.displayWidth, height: frame.displayHeight }
    : { width: frame.width, height: frame.height };
}

type ImageDecoderLike = {
  decode: () => Promise<{ image: VideoFrame }>;
  close: () => void;
};
type ImageDecoderConstructor = new (init: { data: Uint8Array; type: string }) => ImageDecoderLike;

/** Decode directly from the JPEG bytes when WebCodecs is available. */
export async function decodeJpegFrame(jpeg: Uint8Array): Promise<DecodedFrame> {
  const Decoder = (globalThis as typeof globalThis & { ImageDecoder?: ImageDecoderConstructor }).ImageDecoder;
  if (Decoder) {
    let decoder: ImageDecoderLike | null = null;
    try {
      decoder = new Decoder({ data: jpeg, type: "image/jpeg" });
      const result = await decoder.decode();
      return result.image;
    } catch {
      // A browser can expose ImageDecoder while lacking JPEG support. Use the
      // established bitmap path for that case.
    } finally {
      decoder?.close();
    }
  }
  return createImageBitmap(new Blob([jpeg as BlobPart], { type: "image/jpeg" }));
}

/**
 * Per-tab frame counters, kept outside React so counting a frame never re-renders.
 * Published as `window.__browserStreamStats[tabId]`: the fps benchmark reads
 * `snapshot().counts` (received vs drawn) and it is what to read in DevTools when
 * the picture stutters. Observation only: nothing decides on these numbers.
 */
export class StreamTelemetry {
  readonly counts = { received: 0, decoded: 0, drawn: 0 };
  readonly counters = {
    staleCompletions: 0,
    decodeFailures: 0,
    queueOverflowDiscards: 0,
    queueAgeDiscards: 0,
    queueFlushDiscards: 0,
  };

  snapshot() {
    return { counts: { ...this.counts }, counters: { ...this.counters } };
  }
}

type StatsHost = { __browserStreamStats?: Record<string, StreamTelemetry> };

/** The tab's telemetry, published on the global once per tab. */
export function streamTelemetry(tabId: string): StreamTelemetry {
  const host = globalThis as StatsHost;
  host.__browserStreamStats ??= {};
  host.__browserStreamStats[tabId] ??= new StreamTelemetry();
  return host.__browserStreamStats[tabId];
}

export interface QueuedFrame {
  seq: number;
  jpeg: Uint8Array;
}

const MAX_PRESENTATION_FRAMES = 3;
/** A queued frame older than this is skipped, but only once a newer frame is ready to show instead. */
const MAX_QUEUE_AGE_MS = 30;
const MAX_ACTIVE_DECODES = 2;

type PresentationFrame = {
  frame: QueuedFrame;
  arrivedAt: number;
  started: boolean;
  bitmap?: DecodedFrame;
};

/**
 * One ordered queue owns encoded, decoding and ready frames, then paints one per rAF.
 * The newest frame is never dropped: overflow sheds a frame still waiting to decode, and age skips a frame
 * only when a newer one is already decoded, so the last frame after motion always shows.
 * Removed in-flight decodes close their result on completion.
 */
export class FrameDecodeQueue {
  private frames: PresentationFrame[] = [];
  private active = 0;
  private rafId: number | null = null;
  private newestSeq = -1;
  private readonly decode: (jpeg: Uint8Array) => Promise<DecodedFrame>;
  private readonly paint: (bitmap: DecodedFrame) => void;
  private readonly telemetry: StreamTelemetry;
  private readonly clock: {
    now: () => number;
    raf: (cb: FrameRequestCallback) => number;
    cancel: (id: number) => void;
  };

  constructor(
    decode: (jpeg: Uint8Array) => Promise<DecodedFrame>,
    paint: (bitmap: DecodedFrame) => void,
    telemetry = new StreamTelemetry(),
    clock = {
      now: () => performance.now(),
      raf: (cb: FrameRequestCallback) => requestAnimationFrame(cb),
      cancel: (id: number) => cancelAnimationFrame(id),
    },
  ) {
    this.decode = decode;
    this.paint = paint;
    this.telemetry = telemetry;
    this.clock = clock;
  }

  /** Queues a frame; a seq at or below the newest one seen (a replay or a late arrival) is ignored. */
  push(frame: QueuedFrame): void {
    if (frame.seq <= this.newestSeq) return;
    this.newestSeq = frame.seq;
    while (this.frames.length >= MAX_PRESENTATION_FRAMES) {
      // Shed a frame nobody has started decoding first, so slow decodes still finish and paint.
      const waiting = this.frames.findIndex((entry) => !entry.started);
      this.frames.splice(waiting === -1 ? 0 : waiting, 1)[0]?.bitmap?.close();
      this.telemetry.counters.queueOverflowDiscards++;
    }
    this.frames.push({ frame, arrivedAt: this.clock.now(), started: false });
    this.pump();
  }

  /** Drops every queued frame; the next connection numbers its frames from zero again. */
  reset(): void {
    for (const entry of this.frames) entry.bitmap?.close();
    this.telemetry.counters.queueFlushDiscards += this.frames.length;
    this.frames = [];
    if (this.rafId !== null) this.clock.cancel(this.rafId);
    this.rafId = null;
    this.newestSeq = -1;
  }

  private expire() {
    const now = this.clock.now();
    while (
      this.frames.length > 1 &&
      now - (this.frames[0]?.arrivedAt ?? now) > MAX_QUEUE_AGE_MS &&
      this.frames.slice(1).some((entry) => entry.bitmap)
    ) {
      this.frames.shift()?.bitmap?.close();
      this.telemetry.counters.queueAgeDiscards++;
    }
  }

  private pump() {
    for (const entry of this.frames) {
      if (this.active >= MAX_ACTIVE_DECODES) break;
      if (entry.started) continue;
      entry.started = true;
      this.active++;
      void (async () => this.decode(entry.frame.jpeg))()
        .then((bitmap) => {
          if (!this.frames.includes(entry)) {
            this.telemetry.counters.staleCompletions++;
            bitmap.close();
            return;
          }
          entry.bitmap = bitmap;
          this.telemetry.counts.decoded++;
        })
        .catch((error: unknown) => {
          this.telemetry.counters.decodeFailures++;
          this.frames = this.frames.filter((item) => item !== entry);
          console.warn("[browser] frame decode failed", error);
        })
        .finally(() => {
          this.active--;
          this.pump();
        });
    }
    if (this.rafId !== null || !this.frames.some((entry) => entry.bitmap)) return;
    this.rafId = this.clock.raf(() => {
      this.rafId = null;
      this.expire();
      const entry = this.frames[0];
      if (entry?.bitmap) {
        this.frames.shift();
        try {
          this.paint(entry.bitmap);
          this.telemetry.counts.drawn++;
        } finally {
          entry.bitmap.close();
        }
      }
      this.pump();
    });
  }
}
