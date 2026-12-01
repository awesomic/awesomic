/**
 * Time-remaining estimate for an in-flight upload.
 *
 * Measured reality this exists for: a 512 MB file on a 9 Mbps link takes about
 * eight minutes. Without an estimate the user concludes the app is broken and
 * leaves. But a *wrong* estimate is worse than none — a number that jumps by
 * minutes between renders reads as a bug and destroys trust in the whole
 * progress display.
 *
 * So the rule here is silence by default: the estimate has to earn the right to
 * appear (enough steady samples) and loses it immediately when the transfer
 * stops behaving (stall, burst, retry rollback). `null` is a first-class,
 * expected answer — never a failure to compute.
 */

/**
 * Samples below this age cannot produce an estimate at all. Exported so the
 * test asserts the real boundary instead of hardcoding a second copy of it.
 */
export const ETA_MIN_SAMPLING_MS = 15_000;

/** Rolling window; long enough to smooth TCP bursts, short enough to react. */
const ETA_WINDOW_MS = 10_000;

/** If no progress event arrives, the last estimate is no longer trustworthy. */
export const ETA_STALE_AFTER_MS = ETA_WINDOW_MS;

/**
 * Ratio between the fastest and slowest half-window rate before the link is
 * called unstable. A factor of three tolerates ordinary TCP variation while
 * rejecting a stall-then-burst pattern that would swing the estimate wildly.
 */
const ETA_INSTABILITY_FACTOR = 3;

/** Beyond this the number reads as a bug rather than information. */
const ETA_MAX_PLAUSIBLE_SECONDS = 24 * 60 * 60;

/** Below this the upload is effectively finished; counting down looks broken. */
const ETA_ALMOST_DONE_SECONDS = 5;

interface RateSample {
  readonly loaded: number;
  readonly at: number;
}

export interface UploadRateTracker {
  readonly startedAt: number;
  readonly samples: ReadonlyArray<RateSample>;
  /** Bytes/second, or `null` while no trustworthy estimate exists. */
  readonly bytesPerSecond: number | null;
  /** True when throughput swung too hard to name a number honestly. */
  readonly unstable: boolean;
}

export function createUploadRateTracker(now: number): UploadRateTracker {
  return { startedAt: now, samples: [], bytesPerSecond: null, unstable: false };
}

/**
 * Folds one progress event into the tracker.
 *
 * Transmitted bytes are not durable: a failed part rolls them backwards. That
 * rollback invalidates the rate we measured, because it described a transfer
 * that no longer exists — so we restart sampling rather than average across the
 * discontinuity.
 */
export function sampleUploadRate(tracker: UploadRateTracker, loaded: number, now: number): UploadRateTracker {
  const previous = tracker.samples.at(-1);
  if (previous && loaded < previous.loaded) {
    return { startedAt: now, samples: [{ loaded, at: now }], bytesPerSecond: null, unstable: false };
  }

  const samples = [...tracker.samples, { loaded, at: now }].filter((sample) => now - sample.at <= ETA_WINDOW_MS);
  const sampled: UploadRateTracker = { ...tracker, samples, unstable: false };

  if (now - tracker.startedAt < ETA_MIN_SAMPLING_MS) {
    return { ...sampled, bytesPerSecond: null };
  }

  const rate = windowRate(samples);
  if (rate === null) return { ...sampled, bytesPerSecond: null };

  if (isUnstable(samples)) {
    return { ...sampled, bytesPerSecond: null, unstable: true };
  }

  return { ...sampled, bytesPerSecond: rate };
}

/** Seconds remaining, or `null` when no honest estimate is available. */
export function estimateUploadSecondsRemaining(
  tracker: UploadRateTracker,
  loaded: number,
  total: number,
): number | null {
  const rate = tracker.bytesPerSecond;
  if (rate === null || rate <= 0 || total <= 0) return null;
  const remaining = total - loaded;
  if (remaining <= 0) return 0;
  return remaining / rate;
}

/**
 * Renders the estimate as words. Always hedged ("about"), never a countdown to
 * zero, and `null` whenever the honest answer is that we do not know.
 */
export function formatUploadEta(secondsRemaining: number | null): string | null {
  if (secondsRemaining === null || !Number.isFinite(secondsRemaining) || secondsRemaining < 0) return null;
  if (secondsRemaining > ETA_MAX_PLAUSIBLE_SECONDS) return null;
  if (secondsRemaining <= ETA_ALMOST_DONE_SECONDS) return "almost done";

  if (secondsRemaining < 60) {
    // Round to 5s first, then re-check the minute boundary: 57.5s rounds to 60,
    // and "about 60 seconds left" should read as "about 1 minute left".
    const seconds = Math.max(5, Math.round(secondsRemaining / 5) * 5);
    if (seconds < 60) return `about ${seconds} seconds left`;
  }

  const minutes = Math.max(1, Math.round(secondsRemaining / 60));
  if (minutes < 60) return `about ${minutes} minute${minutes === 1 ? "" : "s"} left`;

  const hours = Math.round(secondsRemaining / 3_600);
  return `about ${hours} hour${hours === 1 ? "" : "s"} left`;
}

function windowRate(samples: ReadonlyArray<RateSample>): number | null {
  const first = samples.at(0);
  const last = samples.at(-1);
  if (!first || !last) return null;
  const elapsedMs = last.at - first.at;
  const bytes = last.loaded - first.loaded;
  // Duplicate timestamps would divide by zero; no elapsed time is no evidence.
  if (elapsedMs <= 0 || bytes <= 0) return null;
  return (bytes / elapsedMs) * 1_000;
}

/**
 * Compares the two halves of the window. A link that moved at wildly different
 * speeds within ten seconds cannot support a stable estimate.
 */
function isUnstable(samples: ReadonlyArray<RateSample>): boolean {
  if (samples.length < 3) return false;
  const midpoint = Math.floor(samples.length / 2);
  const firstHalf = windowRate(samples.slice(0, midpoint + 1));
  const secondHalf = windowRate(samples.slice(midpoint));
  if (firstHalf === null || secondHalf === null) return true;
  const faster = Math.max(firstHalf, secondHalf);
  const slower = Math.min(firstHalf, secondHalf);
  if (slower <= 0) return true;
  return faster / slower > ETA_INSTABILITY_FACTOR;
}
