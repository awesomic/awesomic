/**
 * One tab's screencast and the viewers watching it. Frames go out as binary
 * messages (`encodeBrowserFrame`). Every capture is acked on arrival, and
 * conversion is lazy and shared; each viewer then gets the
 * newest frame at its own fps slot, so the last frame after motion always
 * arrives. A backlogged viewer skips frames, steps down its own ladder, and
 * gets the newest frame once it drains; one that refuses `MAX_REFUSED_FRAMES`
 * in a row is dropped.
 */
import {
  BROWSER_STREAM_BUDGETS,
  BROWSER_STREAM_CLOSE,
  type BrowserFrameHeader,
  type BrowserHostMessage,
  type BrowserViewerKind,
  encodeBrowserFrame,
} from "@/shared/browser-contract.ts";
import type { CdpClient } from "./cdp.ts";
import {
  BytePacer,
  captureBudget,
  DegradeLadder,
  type DeviceMetrics,
  deviceMetrics,
  MAX_REFUSED_FRAMES,
  nextFrameSlot,
  SLOW_BEHIND_MS,
  type StreamBudget,
  screencastSize,
  VIEWER_BACKLOG_BYTES,
  viewerBudget,
} from "./pacer.ts";

/** The socket side of a viewer, implemented by the server over a Bun WebSocket. */
export interface ViewerSocket {
  // biome-ignore lint/suspicious/noConfusingVoidType: In-process viewers may omit transport feedback.
  sendBinary(bytes: Uint8Array): number | void;
  sendText(text: string): void;
  bufferedAmount(): number;
  close(code: number, reason: string): void;
}

export class Viewer {
  kind: BrowserViewerKind = "desktop";
  visible = true;
  refused = 0;
  /** A frame was skipped while backlogged; send the newest once the socket drains. */
  missed = false;
  readonly ladder = new DegradeLadder();
  readonly pacer = new BytePacer();
  inFlight = false;
  /** The slot this viewer's last frame went out at. */
  lastSlotAt = Number.NEGATIVE_INFINITY;

  /** Seq of the last frame sent, so a slot never resends the same frame. */
  sentSeq = -1;

  constructor(readonly socket: ViewerSocket) {}

  send(message: BrowserHostMessage): void {
    this.socket.sendText(JSON.stringify(message));
  }
}

/** One-shot timers; tests replace them to drive the frame pacing without real time. */
export interface StreamTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: StreamTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as Timer),
};

/** The shared conversion pump runs at the fastest viewer budget; each viewer then takes its own slots. */
const PUMP_FPS = Math.max(BROWSER_STREAM_BUDGETS.desktop.maxFps, BROWSER_STREAM_BUDGETS.phone.maxFps);

interface Capture {
  budget: StreamBudget;
  metrics: DeviceMetrics;
}

export class TabStream {
  readonly viewers = new Set<Viewer>();
  /** The capture Chrome should run; restarts apply it one at a time and the newest wins. */
  private wanted: Capture | null = null;
  private restarts: Promise<void> = Promise.resolve();
  private metrics: DeviceMetrics = deviceMetrics({ width: 1280, height: 800, dpr: 1, kind: "desktop" });
  private seq = 0;
  private latest: {
    seq: number;
    data: string;
    header: BrowserFrameHeader;
    budget: StreamBudget;
    bytes?: Uint8Array;
  } | null = null;
  private timer: unknown = null;
  private lastPumpAt = Number.NEGATIVE_INFINITY;
  private activeBudget: StreamBudget = viewerBudget({ kind: "desktop", degradeStep: 0 });
  private closed = false;

  constructor(
    private readonly cdp: CdpClient,
    private readonly sessionId: string,
    private readonly now: () => number = Date.now,
    private readonly timers: StreamTimers = realTimers,
  ) {}

  add(viewer: Viewer): void {
    this.viewers.add(viewer);
    this.reconfigure();
  }

  remove(viewer: Viewer): void {
    this.viewers.delete(viewer);
    this.reconfigure();
  }

  broadcast(message: BrowserHostMessage): void {
    for (const viewer of this.viewers) viewer.send(message);
  }

  /** Applies a viewer's viewport to the tab (the most recent viewport wins). */
  async setViewport(viewer: Viewer, input: { width: number; height: number; dpr: number; kind: BrowserViewerKind }) {
    viewer.kind = input.kind;
    this.metrics = deviceMetrics(input);
    await this.cdp.send("Emulation.setDeviceMetricsOverride", { ...this.metrics }, this.sessionId);
    await this.cdp.send(
      "Emulation.setTouchEmulationEnabled",
      { enabled: this.metrics.mobile, maxTouchPoints: this.metrics.mobile ? 5 : 1 },
      this.sessionId,
    );
    this.reconfigure(true);
  }

  setVisible(viewer: Viewer, visible: boolean): void {
    viewer.visible = visible;
    if (visible) {
      viewer.missed = false;
      viewer.sentSeq = -1;
      this.schedule();
    }
    this.reconfigure();
  }

  /**
   * Downstream congestion can live beyond the host socket (relay or decoder).
   * Keep the lateness threshold for arrival jitter and the ladder's step guard.
   */
  reportSlow(viewer: Viewer, behindMs: number): void {
    if (!Number.isFinite(behindMs) || behindMs < SLOW_BEHIND_MS) return;
    this.congested(viewer, true);
  }

  /** Steps recovered viewers back up; called on the host's tick. */
  tick(): void {
    let changed = false;
    for (const viewer of this.viewers) {
      if (viewer.ladder.tick(this.now())) {
        changed = true;
        if (viewer.ladder.step === 0) viewer.send({ type: "degraded", value: false });
      }
    }
    if (changed) this.reconfigure();
  }

  /** The socket drained: a viewer that missed frames gets the newest one at its next slot. */
  drained(viewer: Viewer): void {
    viewer.inFlight = false;
    if (viewer.missed && viewer.visible) {
      viewer.missed = false;
      this.schedule();
    }
  }

  onFrame(params: Record<string, unknown>): void {
    const data = typeof params.data === "string" ? params.data : null;
    const sessionId = typeof params.sessionId === "number" ? params.sessionId : null;
    if (sessionId === null) return;
    if (this.closed) return;
    // Chrome counts unacked frames per screencast, not per frame id: a skipped
    // ack leaks a slot for good. Acking on arrival measured fastest (i8-s2 ABBA).
    this.cdp.send("Page.screencastFrameAck", { sessionId }, this.sessionId).catch(() => {
      // The tab or Chrome went away; its close path tells the viewers.
    });
    if (data === null) return;
    const meta = (params.metadata ?? {}) as Record<string, unknown>;
    const width = Math.round(typeof meta.deviceWidth === "number" ? meta.deviceWidth : this.metrics.width);
    const height = Math.round(typeof meta.deviceHeight === "number" ? meta.deviceHeight : this.metrics.height);
    const seq = this.seq++ >>> 0;
    this.latest = {
      seq,
      data,
      budget: this.activeBudget,
      header: {
        seq,
        width: Math.min(width, 65_535),
        height: Math.min(height, 65_535),
        ts: typeof meta.timestamp === "number" ? meta.timestamp * 1_000 : this.now(),
      },
    };
    if ([...this.viewers].some((viewer) => viewer.visible)) this.schedule();
  }

  /**
   * Ends the stream and closes its viewers: `tabNotFound` when only this tab
   * went away, `hostGone` when the whole browser stopped (viewers then start
   * it again rather than saying the tab was closed).
   */
  close(code: number = BROWSER_STREAM_CLOSE.tabNotFound, reason = "closed"): void {
    this.closed = true;
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
    this.latest = null;
    for (const viewer of this.viewers) {
      viewer.socket.close(code, reason);
    }
    this.viewers.clear();
  }

  /** One shared conversion slot; all viewers reuse its bytes and the single newest raw capture. */
  private schedule(): void {
    if (this.timer !== null || this.closed) return;
    const now = this.now();
    const slot = nextFrameSlot(this.lastPumpAt, now, PUMP_FPS);
    this.timer = this.timers.set(
      () => {
        this.timer = null;
        const now = this.now();
        const frame = this.latest;
        if (this.closed || !frame) return;
        this.lastPumpAt = slot;
        let waiting = false;
        for (const viewer of this.viewers) {
          if (!viewer.visible || frame.seq === viewer.sentSeq) continue;
          if (viewer.inFlight) {
            viewer.missed = true;
            continue;
          }
          const budget = this.fittedBudget(viewer);
          const bytes = viewer.pacer.frameBytes(frame.budget);
          // Shared capture stays at the best viewer's setting. Fit a slower viewer
          // to the actual shared bytes, not the size predicted for its desired setting.
          const fps =
            bytes > 0 ? Math.min(budget.maxFps, (0.8 * viewer.pacer.drainBytesPerSecond) / bytes) : budget.maxFps;
          const next = nextFrameSlot(viewer.lastSlotAt, now, fps);
          if (next > now + 0.001) {
            waiting = true;
            continue;
          }
          viewer.lastSlotAt = next;
          this.deliverTo(viewer, frame);
          if (viewer.missed && !viewer.inFlight && viewer.socket.bufferedAmount() <= VIEWER_BACKLOG_BYTES)
            waiting = true;
        }
        this.reconfigure();
        if (waiting) this.schedule();
      },
      Math.max(0, slot - now),
    );
  }

  private fittedBudget(viewer: Viewer): StreamBudget {
    const bytes = viewer.pacer.budget(viewer.kind);
    const ladder = viewerBudget(this.budgetInput(viewer));
    return {
      quality: Math.min(bytes.quality, ladder.quality),
      scale: Math.min(bytes.scale, ladder.scale),
      maxFps: Math.min(bytes.maxFps, ladder.maxFps),
    };
  }

  private budgetInput(viewer: Viewer) {
    return { kind: viewer.kind, degradeStep: viewer.ladder.step };
  }

  private congested(viewer: Viewer, sustained = false): void {
    if (!viewer.ladder.congested(this.now(), sustained)) return;
    viewer.send({ type: "degraded", value: true });
    this.reconfigure();
  }

  private deliverTo(viewer: Viewer, frame: NonNullable<TabStream["latest"]>): void {
    if (viewer.socket.bufferedAmount() > VIEWER_BACKLOG_BYTES) {
      viewer.missed = true;
      viewer.refused += 1;
      if (viewer.refused >= MAX_REFUSED_FRAMES) {
        this.viewers.delete(viewer);
        viewer.socket.close(BROWSER_STREAM_CLOSE.hostGone, "too slow");
        this.reconfigure();
        return;
      }
      this.congested(viewer);
      return;
    }
    viewer.refused = 0;
    if (!frame.bytes) frame.bytes = encodeBrowserFrame(frame.header, Buffer.from(frame.data, "base64"));
    viewer.pacer.observeFrame(frame.bytes.byteLength, frame.budget);
    const result = viewer.socket.sendBinary(frame.bytes);
    viewer.inFlight = result === -1;
    viewer.missed = result === 0;
    if (result !== 0) viewer.sentSeq = frame.seq;
  }

  /**
   * Starts, restarts or stops the screencast to match the visible viewers'
   * capture budget. Restarts run one at a time; a queued restart that is no
   * longer the wanted capture is skipped, so the newest setting always wins.
   */
  private reconfigure(force = false): void {
    if (this.closed) return;
    const visible = [...this.viewers].filter((viewer) => viewer.visible);
    const budget = captureBudget(visible.map((viewer) => this.fittedBudget(viewer)));
    const current = this.wanted;
    const same =
      !force &&
      (budget === null
        ? current === null
        : current !== null && current.budget.quality === budget.quality && current.budget.scale === budget.scale);
    if (same) return;
    const target = budget ? { budget, metrics: this.metrics } : null;
    this.wanted = target;
    this.restarts = this.restarts.then(() => this.apply(target));
  }

  private async apply(target: Capture | null): Promise<void> {
    if (this.closed || target !== this.wanted) return;
    try {
      await this.cdp.send("Page.stopScreencast", {}, this.sessionId).catch(() => {
        // Nothing to stop when no screencast runs yet.
      });
      if (!target || this.closed || target !== this.wanted) return;
      const size = screencastSize(target.metrics, target.budget);
      await this.cdp.send(
        "Page.startScreencast",
        {
          format: "jpeg",
          quality: target.budget.quality,
          maxWidth: size.maxWidth,
          maxHeight: size.maxHeight,
          everyNthFrame: 1,
        },
        this.sessionId,
      );
      this.activeBudget = target.budget;
      await this.cdp.send("Page.bringToFront", {}, this.sessionId);
    } catch {
      // The tab closed while (re)starting; `close()` already told its viewers.
    }
  }
}
