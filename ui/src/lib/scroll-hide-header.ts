/**
 * Hide-on-scroll for a phone's top bar: reading down slides the bar away,
 * any deliberate scroll up brings it back. Pure so the thresholds are tested
 * without a browser.
 */

/** Scroll travel in one direction before the bar changes state. */
const TRAVEL_PX = 24;

export interface ScrollHideHeaderState {
  hidden: boolean;
  /** The scroll position the current run of travel started from. */
  anchor: number;
  lastTop: number;
}

export interface ScrollHideHeaderSample {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  /** The bar's own height: within it of the top the bar always shows. */
  headerHeight: number;
  /**
   * The reader moved the list (touch, momentum, wheel, keys). Anything else —
   * the chat following a streamed reply, the keyboard resizing the list, a
   * smooth "Jump to latest" — moves the position without asking for the bar.
   */
  byReader: boolean;
}

export function initialScrollHideHeaderState(scrollTop = 0): ScrollHideHeaderState {
  return { hidden: false, anchor: scrollTop, lastTop: scrollTop };
}

/**
 * Next bar state for one scroll event. Returns the same object when nothing
 * changed, so a scroll listener can bail out cheaply.
 */
export function nextScrollHideHeaderState(
  state: ScrollHideHeaderState,
  { scrollTop, scrollHeight, clientHeight, headerHeight, byReader }: ScrollHideHeaderSample,
): ScrollHideHeaderState {
  const maxTop = Math.max(0, scrollHeight - clientHeight);
  // iOS rubber-banding reports positions past either end, and its bounce back
  // reads as a reversal; neither is the reader asking for the bar.
  if (scrollTop < 0 || scrollTop > maxTop) return state;
  if (scrollTop === state.lastTop) return state;
  if (scrollTop <= headerHeight) return { hidden: false, anchor: scrollTop, lastTop: scrollTop };
  // Not the reader: keep the bar as it is and measure the next run from here.
  if (!byReader) return { ...state, anchor: scrollTop, lastTop: scrollTop };

  const down = scrollTop > state.lastTop;
  const runDown = state.lastTop >= state.anchor;
  // A turn in direction starts a new run from where it turned.
  const anchor = down === runDown ? state.anchor : state.lastTop;
  const travel = scrollTop - anchor;
  let hidden = state.hidden;
  if (travel >= TRAVEL_PX) hidden = true;
  else if (travel <= -TRAVEL_PX) hidden = false;
  return { hidden, anchor, lastTop: scrollTop };
}
