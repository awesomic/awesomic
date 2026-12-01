/**
 * Frame budgets for one tab's screencast. Every viewer has a budget (desktop
 * ≤ 72 fps, phone ≤ 72 fps, both ~q50) and its own degrade ladder, driven by
 * its socket's queued bytes and its own sustained-lag reports. Chrome captures once per
 * tab at the least-degraded quality/scale; each viewer is paced to its own fps.
 */
import { BROWSER_STREAM_BUDGETS, type BrowserViewerKind } from "@/shared/browser-contract.ts";

/** A viewer's "slow" report counts only when it says frames are this late. */
export const SLOW_BEHIND_MS = 400;
/** A viewer that refuses this many frames in a row is dropped. */
export const MAX_REFUSED_FRAMES = 90;
/** After this long with no congestion, a degraded viewer steps back up one step (step 3 → 0 in 750 ms). */
export const DEGRADE_RECOVER_MS = 250;
/** Congestion must persist this long (no quiet gap over DEGRADE_RECOVER_MS) before the first step down. */
export const SUSTAINED_LAG_MS = 500;
/** A congested viewer steps down at most this often. */
const DEGRADE_STEP_DOWN_MS = 1_000;
/**
 * A viewer repeats its "slow" report every 2 s while it stays behind (the app's
 * SLOW_REPORT_INTERVAL_MS), so a step taken on that report holds this long
 * instead of flapping back up between two reports.
 */
export const SLOW_REPORT_HOLD_MS = 2_500;
/** Bytes a viewer may have queued before it is skipped for a frame. */
export const VIEWER_BACKLOG_BYTES = 512 * 1024;
const MAX_DEGRADE_STEP = 3;

interface ViewerBudgetInput {
  kind: BrowserViewerKind;
  /** 0 = full budget; 1 lower quality; 2 + lower resolution; 3 + lower fps. */
  degradeStep: number;
}

export interface StreamBudget {
  quality: number;
  maxFps: number;
  /** Scale on the viewport for the screencast's max width/height. */
  scale: number;
}

export function viewerBudget(input: ViewerBudgetInput): StreamBudget {
  const base = BROWSER_STREAM_BUDGETS[input.kind];
  const step = Math.max(0, Math.min(MAX_DEGRADE_STEP, Math.trunc(input.degradeStep)));
  return {
    quality: step >= 1 ? base.quality - 15 : base.quality,
    scale: step >= 2 ? 0.75 : 1,
    maxFps: step >= 3 ? Math.max(5, Math.floor(base.maxFps / 2)) : base.maxFps,
  };
}

/**
 * The one capture setting for a tab: the best quality/scale any visible viewer
 * may take, so a congested viewer never degrades the others (it gets fewer
 * frames instead). Null when nobody watches.
 */
export function captureBudget(budgets: readonly StreamBudget[]): StreamBudget | null {
  if (budgets.length === 0) return null;
  return {
    quality: Math.max(...budgets.map((b) => b.quality)),
    maxFps: Math.max(...budgets.map((b) => b.maxFps)),
    scale: Math.max(...budgets.map((b) => b.scale)),
  };
}

interface ViewportInput {
  width: number;
  height: number;
  dpr: number;
  kind: BrowserViewerKind;
}

export interface DeviceMetrics {
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
}

/**
 * The emulated viewport for a viewer: CSS size clamped to sane bounds, always at
 * device scale 1. A viewer's dpr is ignored on purpose: scale 2 quadruples render,
 * encode and bytes per frame, which costs more fps than the sharper text is worth.
 */
export function deviceMetrics(input: ViewportInput): DeviceMetrics {
  const width = Math.max(200, Math.min(3840, Math.round(Number.isFinite(input.width) ? input.width : 1280)));
  const height = Math.max(200, Math.min(2400, Math.round(Number.isFinite(input.height) ? input.height : 800)));
  return { width, height, deviceScaleFactor: 1, mobile: input.kind === "phone" };
}

/** Screencast size limits for a metrics + budget pair, within the pixel cap. */
export function screencastSize(metrics: DeviceMetrics, budget: StreamBudget): { maxWidth: number; maxHeight: number } {
  let maxWidth = metrics.width * metrics.deviceScaleFactor * budget.scale;
  let maxHeight = metrics.height * metrics.deviceScaleFactor * budget.scale;
  const cap = BROWSER_STREAM_BUDGETS.maxPixels;
  if (maxWidth * maxHeight > cap) {
    const shrink = Math.sqrt(cap / (maxWidth * maxHeight));
    maxWidth *= shrink;
    maxHeight *= shrink;
  }
  return { maxWidth: Math.floor(maxWidth), maxHeight: Math.floor(maxHeight) };
}

/** One viewer's degrade ladder; returns whether its step changed. */
export class DegradeLadder {
  step = 0;
  private lastCongestedAt = Number.NEGATIVE_INFINITY;
  private lastChangeAt = Number.NEGATIVE_INFINITY;
  private streakStartAt = Number.NEGATIVE_INFINITY;
  private lastSustainedAt = Number.NEGATIVE_INFINITY;

  /**
   * The host saw this viewer congested. A host-backlog burst shorter than SUSTAINED_LAG_MS never
   * steps down, at any step; `sustained` marks a signal that already measured lasting lag
   * (the viewer's report of 400+ ms behind), which steps down at once and holds.
   */
  congested(now: number, sustained = false): boolean {
    if (now - this.lastCongestedAt > DEGRADE_RECOVER_MS) this.streakStartAt = now;
    this.lastCongestedAt = now;
    if (sustained) this.lastSustainedAt = now;
    if (!sustained && now - this.streakStartAt < SUSTAINED_LAG_MS) return false;
    if (this.step >= MAX_DEGRADE_STEP || now - this.lastChangeAt < DEGRADE_STEP_DOWN_MS) return false;
    this.step += 1;
    this.lastChangeAt = now;
    return true;
  }

  /** Steps back up one step per quiet `DEGRADE_RECOVER_MS`; returns whether its step changed. */
  tick(now: number): boolean {
    if (this.step === 0) return false;
    if (now - this.lastCongestedAt < DEGRADE_RECOVER_MS || now - this.lastChangeAt < DEGRADE_RECOVER_MS) return false;
    if (now - this.lastSustainedAt < SLOW_REPORT_HOLD_MS) return false;
    this.step -= 1;
    this.lastChangeAt = now;
    return true;
  }
}

/**
 * The time of a viewer's next frame slot. Slots advance by exactly 1000/maxFps
 * from the previous slot (no rounding, so 72 fps stays 72 fps); a viewer that
 * fell more than a slot behind restarts from now instead of bursting.
 */
export function nextFrameSlot(lastSlotAt: number, now: number, maxFps: number): number {
  const interval = 1_000 / Math.max(Number.EPSILON, maxFps);
  if (!Number.isFinite(lastSlotAt)) return now;
  const slot = lastSlotAt + interval;
  return slot < now - interval ? now : slot;
}

/** After this long with every send accepted at once, the socket is treated as unconstrained again. */
export const PACER_FORGET_MS = 1_000;

/**
 * Per-socket service rate. Only a backpressured send measures the link (send to
 * drain); a send Bun accepts at once only shows the link kept up, so after
 * `PACER_FORGET_MS` of those the estimate is dropped and the full budget returns.
 */
export class BytePacer {
  drainBytesPerSecond = Number.POSITIVE_INFINITY;
  private blocked: { bytes: number; at: number } | null = null;
  private lastBlockedAt = Number.NEGATIVE_INFINITY;
  private sizes = new Map<string, number>();
  private reference = 0;

  observeFrame(bytes: number, budget: StreamBudget): void {
    const key = this.key(budget);
    const previous = this.sizes.get(key);
    this.sizes.set(key, previous === undefined ? bytes : previous * 0.5 + bytes * 0.5);
    this.reference = (this.sizes.get(key) ?? bytes) / this.weight(budget);
  }

  frameBytes(budget: StreamBudget): number {
    return this.sizes.get(this.key(budget)) ?? this.reference * this.weight(budget);
  }

  sent(bytes: number, start: number, end: number, result: number): void {
    if (result === 0) return; // Bun dropped it: no bytes were serviced.
    if (result === -1) {
      this.blocked = { bytes, at: start };
      this.lastBlockedAt = start;
      return;
    }
    if (end - this.lastBlockedAt > PACER_FORGET_MS) this.drainBytesPerSecond = Number.POSITIVE_INFINITY;
  }

  drained(now: number): void {
    if (!this.blocked) return;
    this.sample(this.blocked.bytes, now - this.blocked.at);
    this.blocked = null;
    this.lastBlockedAt = now;
  }

  budget(kind: BrowserViewerKind): StreamBudget {
    let budget = viewerBudget({ kind, degradeStep: 0 });
    if (!this.reference || !Number.isFinite(this.drainBytesPerSecond)) return budget;
    const capacity = this.drainBytesPerSecond * 0.8;
    for (let step = 0; step <= 2; step++) {
      budget = viewerBudget({ kind, degradeStep: step });
      if (budget.maxFps * this.frameBytes(budget) <= capacity) return budget;
    }
    return { ...budget, maxFps: Math.min(budget.maxFps, capacity / this.frameBytes(budget)) };
  }

  private sample(bytes: number, duration: number): void {
    const rate = (bytes * 1000) / Math.max(1, duration);
    this.drainBytesPerSecond = Number.isFinite(this.drainBytesPerSecond)
      ? this.drainBytesPerSecond * 0.5 + rate * 0.5
      : rate;
  }

  private key(budget: StreamBudget): string {
    return `${budget.quality}/${budget.scale}`;
  }
  // Prediction for unobserved settings only; measured EWMAs replace it immediately.
  private weight(budget: StreamBudget): number {
    return (budget.quality / 50) * budget.scale ** 2;
  }
}
