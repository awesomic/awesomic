import { describe, expect, test } from "bun:test";
import {
  initialScrollHideHeaderState,
  nextScrollHideHeaderState,
  type ScrollHideHeaderState,
} from "../scroll-hide-header";

const HEIGHT = 4000;
const VIEWPORT = 700;
const HEADER = 60;
// The module's travel threshold, restated so a change to it is a visible test edit.
const TRAVEL = 24;

interface Sample {
  top: number;
  byReader?: boolean;
  scrollHeight?: number;
  clientHeight?: number;
}

function scrollThrough(start: ScrollHideHeaderState, samples: Array<number | Sample>): ScrollHideHeaderState {
  return samples.reduce<ScrollHideHeaderState>((state, sample) => {
    const {
      top,
      byReader = true,
      scrollHeight = HEIGHT,
      clientHeight = VIEWPORT,
    } = typeof sample === "number" ? { top: sample } : sample;
    return nextScrollHideHeaderState(state, {
      scrollTop: top,
      scrollHeight,
      clientHeight,
      headerHeight: HEADER,
      byReader,
    });
  }, start);
}

describe("nextScrollHideHeaderState", () => {
  const reading = initialScrollHideHeaderState(1000);

  test("reading down past the travel threshold hides the bar", () => {
    expect(scrollThrough(reading, [1010, 1020]).hidden).toBe(false);
    expect(scrollThrough(reading, [1010, 1020, 1000 + TRAVEL]).hidden).toBe(true);
  });

  test("a deliberate scroll up brings it back, a jitter does not", () => {
    const hidden = scrollThrough(reading, [1100]);
    expect(hidden.hidden).toBe(true);
    expect(scrollThrough(hidden, [1090]).hidden).toBe(true);
    expect(scrollThrough(hidden, [1090, 1100 - TRAVEL]).hidden).toBe(false);
  });

  test("travel counts from the turn, not from where the bar last changed", () => {
    // Down 100 (hidden), up 20 (still hidden), down again 10: a fresh 10px run, not 90.
    const state = scrollThrough(reading, [1100, 1080, 1090]);
    expect(state.hidden).toBe(true);
    const shown = scrollThrough(state, [1060]);
    expect(shown.hidden).toBe(false);
    expect(scrollThrough(shown, [1070]).hidden).toBe(false);
  });

  test("within the bar's height of the top the bar always shows", () => {
    const hidden = scrollThrough(initialScrollHideHeaderState(200), [400]);
    expect(hidden.hidden).toBe(true);
    expect(scrollThrough(hidden, [HEADER]).hidden).toBe(false);
    // Even when the chat itself scrolled there.
    expect(scrollThrough(hidden, [{ top: 0, byReader: false }]).hidden).toBe(false);
  });

  test("iOS rubber-band positions past either end are ignored", () => {
    const hidden = scrollThrough(reading, [1100]);
    expect(scrollThrough(hidden, [HEIGHT - VIEWPORT + 40])).toBe(hidden);
    expect(scrollThrough(hidden, [-30])).toBe(hidden);
  });

  test("a smooth tail-follow scroll over many frames never hides the bar", () => {
    // The chat follows a streamed reply: content grows once, then the smooth
    // scroll lands over several frames at the same height.
    const frames = [1010, 1030, 1060, 1100, 1150, 1200].map((top) => ({
      top,
      byReader: false,
      scrollHeight: HEIGHT + 200,
    }));
    expect(scrollThrough(reading, frames).hidden).toBe(false);
  });

  test("the keyboard shrinking the list and the chat pinning its tail never hides the bar", () => {
    const pinned = scrollThrough(reading, [{ top: 1320, byReader: false, clientHeight: VIEWPORT - 320 }]);
    expect(pinned.hidden).toBe(false);
    // Closing the keyboard is not a scroll up either.
    const hidden = scrollThrough(reading, [1100]);
    expect(scrollThrough(hidden, [{ top: 900, byReader: false }]).hidden).toBe(true);
  });

  test("the reader's next scroll measures from where the chat left the position", () => {
    const moved = scrollThrough(reading, [{ top: 1300, byReader: false }]);
    expect(scrollThrough(moved, [1310]).hidden).toBe(false);
    expect(scrollThrough(moved, [1300 + TRAVEL]).hidden).toBe(true);
  });

  test("a reader scrolling up while a reply streams still gets the bar back", () => {
    const hidden = scrollThrough(reading, [1100]);
    const streaming = [1090, 1080, 1070].map((top, index) => ({ top, scrollHeight: HEIGHT + 50 * (index + 1) }));
    expect(scrollThrough(hidden, streaming).hidden).toBe(false);
  });

  test("an unchanged position returns the same state so the listener can bail out", () => {
    const state = scrollThrough(reading, [1010]);
    expect(scrollThrough(state, [1010])).toBe(state);
  });
});
