import { describe, expect, it } from "bun:test";
import {
  EVENT_STREAM_BACKGROUND_STALE_MS,
  EVENT_STREAM_RETURN_FRESH_MS,
  EVENT_STREAM_SILENT_STALE_MS,
  FOREGROUND_RETURN_DEDUPE_MS,
  type ForegroundState,
  foldForegroundSignal,
  readChatStream,
  registerChatStream,
  shouldRecoverForegroundStream,
  shouldRecoverSilentStream,
  shouldResumeOnReturn,
} from "../foreground-recovery";

const here: ForegroundState = { hiddenAt: null, lastReturnAt: null };

describe("foldForegroundSignal", () => {
  it("returns once with the measured time away when a hidden page becomes visible", () => {
    const away = foldForegroundSignal(here, { type: "visibilitychange", visibilityState: "hidden" }, 1_000);
    expect(away).toEqual({ state: { hiddenAt: 1_000, lastReturnAt: null }, returned: null });
    expect(foldForegroundSignal(away.state, { type: "visibilitychange", visibilityState: "visible" }, 3_500)).toEqual({
      state: { hiddenAt: null, lastReturnAt: 3_500 },
      returned: { awayMs: 2_500 },
    });
  });

  it("ignores a repeated visible signal without a trip away", () => {
    expect(foldForegroundSignal(here, { type: "visibilitychange", visibilityState: "visible" }, 1_000).returned).toBe(
      null,
    );
  });

  it("measures a Capacitor pause to resume trip", () => {
    const paused = foldForegroundSignal(here, { type: "pause" }, 1_000);
    expect(foldForegroundSignal(paused.state, { type: "resume" }, 9_000).returned).toEqual({ awayMs: 8_000 });
  });

  it("returns with an unknown time away on a resume the web view never saw leave", () => {
    expect(foldForegroundSignal(here, { type: "resume" }, 1_000).returned).toEqual({ awayMs: null });
  });

  it("counts a resume and a visible page from one trip as one return, in either order", () => {
    const hidden = foldForegroundSignal(here, { type: "pause" }, 0).state;
    const visibleFirst = foldForegroundSignal(hidden, { type: "visibilitychange", visibilityState: "visible" }, 6_000);
    expect(visibleFirst.returned).toEqual({ awayMs: 6_000 });
    expect(foldForegroundSignal(visibleFirst.state, { type: "resume" }, 6_400).returned).toBe(null);

    const resumeFirst = foldForegroundSignal(hidden, { type: "resume" }, 6_000);
    expect(resumeFirst.returned).toEqual({ awayMs: 6_000 });
    expect(
      foldForegroundSignal(resumeFirst.state, { type: "visibilitychange", visibilityState: "visible" }, 6_100).returned,
    ).toBe(null);
  });

  it("returns again on a resume more than a second after the last return", () => {
    const returned = foldForegroundSignal(here, { type: "resume" }, 1_000).state;
    expect(foldForegroundSignal(returned, { type: "resume" }, 1_000 + FOREGROUND_RETURN_DEDUPE_MS).returned).toEqual({
      awayMs: null,
    });
  });

  it("treats the network coming back as a return of unknown length, but not while still away", () => {
    expect(foldForegroundSignal(here, { type: "online" }, 1_000).returned).toEqual({ awayMs: null });
    const away = foldForegroundSignal(here, { type: "visibilitychange", visibilityState: "hidden" }, 0).state;
    const online = foldForegroundSignal(away, { type: "online" }, 500);
    expect(online.returned).toBe(null);
    expect(
      foldForegroundSignal(online.state, { type: "visibilitychange", visibilityState: "visible" }, 9_000).returned,
    ).toEqual({ awayMs: 9_000 });
  });

  it("returns when the page is restored from the back-forward cache, but not on a first load", () => {
    expect(foldForegroundSignal(here, { type: "pageshow", persisted: true }, 1_000).returned).toEqual({ awayMs: null });
    expect(foldForegroundSignal(here, { type: "pageshow", persisted: false }, 1_000).returned).toBe(null);
  });

  it("does not return twice when a restore also reports the page visible", () => {
    const away = foldForegroundSignal(here, { type: "visibilitychange", visibilityState: "hidden" }, 0).state;
    const restored = foldForegroundSignal(away, { type: "pageshow", persisted: true }, 5_000);
    expect(
      foldForegroundSignal(restored.state, { type: "visibilitychange", visibilityState: "visible" }, 5_100).returned,
    ).toBe(null);
  });
});

describe("shouldResumeOnReturn", () => {
  const flowing = { isOpen: true, silentForMs: 3_000 };

  it("keeps an open stream that was hearing keepalives through a short trip", () => {
    expect(shouldResumeOnReturn({ awayMs: 2_000, ...flowing })).toBe(false);
    expect(shouldResumeOnReturn({ awayMs: EVENT_STREAM_BACKGROUND_STALE_MS, ...flowing })).toBe(false);
  });

  it("reconnects an open stream after a short trip when its last keepalive is 20 s old", () => {
    expect(shouldResumeOnReturn({ awayMs: 2_000, isOpen: true, silentForMs: 20_000 })).toBe(true);
    expect(shouldResumeOnReturn({ awayMs: 2_000, isOpen: true, silentForMs: EVENT_STREAM_RETURN_FRESH_MS + 1 })).toBe(
      true,
    );
  });

  it("reconnects after a longer trip, a closed stream, or an unknown time away", () => {
    expect(shouldResumeOnReturn({ awayMs: EVENT_STREAM_BACKGROUND_STALE_MS + 1, ...flowing })).toBe(true);
    expect(shouldResumeOnReturn({ awayMs: 1_000, isOpen: false, silentForMs: 0 })).toBe(true);
    expect(shouldResumeOnReturn({ awayMs: null, ...flowing })).toBe(true);
  });
});

describe("readChatStream", () => {
  it("reads the registered stream for its session and nothing after it unregisters", () => {
    const stop = registerChatStream("session-a", () => ({ isOpen: true, silentForMs: 10 }));
    expect(readChatStream("session-a")).toEqual({ isOpen: true, silentForMs: 10 });
    expect(readChatStream("session-b").isOpen).toBe(false);
    expect(readChatStream(null).isOpen).toBe(false);
    stop();
    expect(readChatStream("session-a").isOpen).toBe(false);
  });
});

describe("shouldRecoverForegroundStream", () => {
  it("recovers a non-open stream immediately after the app returns", () => {
    expect(shouldRecoverForegroundStream({ isOpen: false, hiddenDurationMs: 0 })).toBe(true);
  });

  it("leaves a briefly hidden open stream alone", () => {
    expect(shouldRecoverForegroundStream({ isOpen: true, hiddenDurationMs: EVENT_STREAM_BACKGROUND_STALE_MS })).toBe(
      false,
    );
  });

  it("recovers an open stream once it crosses the shared stale threshold", () => {
    expect(
      shouldRecoverForegroundStream({
        isOpen: true,
        hiddenDurationMs: EVENT_STREAM_BACKGROUND_STALE_MS + 1,
      }),
    ).toBe(true);
  });
});

describe("shouldRecoverSilentStream", () => {
  it("leaves a stream alone until three keepalives in a row are missing", () => {
    expect(shouldRecoverSilentStream({ heartbeatSeen: true, silentForMs: EVENT_STREAM_SILENT_STALE_MS })).toBe(false);
    expect(shouldRecoverSilentStream({ heartbeatSeen: true, silentForMs: EVENT_STREAM_SILENT_STALE_MS + 1 })).toBe(
      true,
    );
  });

  it("never calls a stream silent before the server proved it sends keepalives", () => {
    expect(shouldRecoverSilentStream({ heartbeatSeen: false, silentForMs: EVENT_STREAM_SILENT_STALE_MS * 10 })).toBe(
      false,
    );
  });
});
