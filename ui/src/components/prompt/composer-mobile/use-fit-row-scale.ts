import { type RefObject, useLayoutEffect, useRef } from "react";

/** Below this the icons stop reading as buttons; a row this crowded wraps instead. */
export const MIN_FIT_ROW_SCALE = 0.7;

/**
 * The phone new-chat row (plus, Agent chip, settings capsule, mic, send) needs 0.65 to stay one line
 * at 320px; it may shrink that far. A chat's row takes the same floor, as it is fitted on that row's track.
 */
export const NEW_CHAT_ROW_MIN_SCALE = 0.6;

/**
 * How wide the phone new-chat row lays out without its Agent/Human chip, in rem: Add and the mic and
 * Send at 2.75rem each, the settings capsule at 9.5rem (`w-38`), the 0.25rem between mic and Send and
 * two 0.375rem gaps.
 */
const NEW_CHAT_ROW_REM = 18.75;

/** The new-chat row's Agent/Human chip (`w-28`, 7rem) and the 0.375rem gap after it. */
const NEW_CHAT_SWITCH_REM = 7.375;

/**
 * The least width a chat's row is measured at (`trackRem`), in rem: the new-chat row's on the same
 * phone, with its Agent/Human chip when that row shows one (`useResponsibilitySwitchShown`). A chat's
 * row is shorter (no project slot, no chip), so it then scales exactly as the new-chat row does and the
 * two composers' controls read the same size. Change these widths with the new-chat row's.
 */
export function newChatRowTrackRem(switchShown: boolean): number {
  return switchShown ? NEW_CHAT_ROW_REM + NEW_CHAT_SWITCH_REM : NEW_CHAT_ROW_REM;
}

/** The smallest touch target on screen (Apple's 44pt): a shrunken row's controls keep it where there is room. */
export const MIN_TOUCH_TARGET_PX = 44;

/**
 * How far past the row a touch target may reach, in screen px: the room `MobileComposerLayout`'s fold
 * leaves clear around the row — the composer's padding beside and below it (`p-2.5`), and above it
 * the gap to the editor (`gap-2`), so a target never covers the prompt or an attachment.
 */
export const ROW_TOUCH_ROOM_PX = 10;
export const ROW_TOUCH_ROOM_ABOVE_PX = 8;

/** Marks a control whose touch target a fitted row has grown; `index.css` draws it from `--touch-*`. */
export const FIT_TOUCH_TARGET_ATTR = "data-fit-touch-target";
const TOUCH_SIDES = ["--touch-top", "--touch-right", "--touch-bottom", "--touch-left"] as const;

/** A stretch of one axis, in screen px. */
export interface TouchSpan {
  start: number;
  end: number;
}

/**
 * Touch spans along one axis for the controls of a row, given their spans on screen left to right:
 * each grows toward `minTarget` around its control without covering a neighbour, so a tap always lands
 * on the control it is nearest to. Two small neighbours split the gap between them; a neighbour already
 * `minTarget` wide gives the whole gap to the small one. The first and last may reach out to `bounds`;
 * a control already `minTarget` long keeps its own span.
 */
export function rowTouchSpans(
  controls: readonly TouchSpan[],
  bounds: TouchSpan,
  minTarget: number = MIN_TOUCH_TARGET_PX,
): TouchSpan[] {
  const small = controls.map((control) => control.end - control.start < minTarget);
  const edges = controls.slice(0, -1).map((control, i) => {
    const next = controls[i + 1] as TouchSpan;
    if (small[i] && !small[i + 1]) return next.start;
    if (!small[i] && small[i + 1]) return control.end;
    return (control.end + Math.max(control.end, next.start)) / 2;
  });
  return controls.map((control, i) => {
    if (!small[i]) return { start: control.start, end: control.end };
    const cellStart = Math.min(control.start, edges[i - 1] ?? bounds.start);
    const cellEnd = Math.max(control.end, edges[i] ?? bounds.end);
    const center = (control.start + control.end) / 2;
    // Centred when the cell allows; pushed off a near edge toward the far one; never past either.
    const start = Math.max(cellStart, Math.min(center - minTarget / 2, cellEnd - minTarget));
    return { start, end: Math.min(cellEnd, start + minTarget) };
  });
}

/**
 * Grows the touch target of every control in a row scaled by `scale` back toward 44px on screen
 * (`rowTouchSpans`), as `--touch-*` reaches in the row's own px, and returns the controls it marked.
 * The phone stylesheet's 44px `::after` hit areas are drawn in the row's px too, so a transform
 * shrinks them with the row; these replace them while it is scaled.
 */
function growTouchTargets(row: HTMLElement, scale: number): HTMLElement[] {
  const rowBox = row.getBoundingClientRect();
  // A control that is not laid out (hidden, or a copy in the folded pill) has an empty box and no target.
  const controls = Array.from(row.querySelectorAll<HTMLElement>("button"))
    .map((control) => ({ control, box: control.getBoundingClientRect() }))
    .filter(({ box }) => box.width > 0 && box.height > 0)
    .sort((a, b) => a.box.left - b.box.left);
  // Spans run along one line; a row that wrapped (dictation, or wider than the floor allows) keeps
  // the stylesheet's own hit areas rather than growing one line's targets into the other.
  const tops = controls.map(({ box }) => box.top + box.height / 2);
  if (Math.max(...tops) - Math.min(...tops) > 1) return [];
  const across = rowTouchSpans(
    controls.map(({ box }) => ({ start: box.left, end: box.right })),
    { start: rowBox.left - ROW_TOUCH_ROOM_PX, end: rowBox.right + ROW_TOUCH_ROOM_PX },
  );
  const bounds = { start: rowBox.top - ROW_TOUCH_ROOM_ABOVE_PX, end: rowBox.bottom + ROW_TOUCH_ROOM_PX };
  controls.forEach(({ control, box }, i) => {
    const [down] = rowTouchSpans([{ start: box.top, end: box.bottom }], bounds);
    const span = across[i] as TouchSpan;
    const reach = [
      box.top - (down as TouchSpan).start,
      span.end - box.right,
      (down as TouchSpan).end - box.bottom,
      box.left - span.start,
    ];
    control.setAttribute(FIT_TOUCH_TARGET_ATTR, "");
    TOUCH_SIDES.forEach((side, j) => {
      control.style.setProperty(side, `${Math.max(0, reach[j] as number) / scale}px`);
    });
  });
  return controls.map(({ control }) => control);
}

function releaseTouchTargets(controls: readonly HTMLElement[]): void {
  for (const control of controls) {
    control.removeAttribute(FIT_TOUCH_TARGET_ATTR);
    for (const side of TOUCH_SIDES) control.style.removeProperty(side);
  }
}

/** A track width in rem, in px at the page's root font size, which the row's rem sizes follow. */
function rowTrackPx(trackRem: number): number {
  if (trackRem <= 0) return 0;
  const rootFontPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  return trackRem * rootFontPx;
}

/** The row's items laid side by side: their widths plus the gaps between them. */
function naturalRowWidth(row: HTMLElement): number {
  let width = 0;
  let count = 0;
  const walk = (el: Element) => {
    for (const child of el.children) {
      if (!(child instanceof HTMLElement)) continue;
      // Picker wrappers are `display: contents`; their buttons are the items.
      if (getComputedStyle(child).display === "contents") walk(child);
      else {
        width += child.offsetWidth;
        count += 1;
      }
    }
  };
  walk(row);
  const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
  return width + gap * Math.max(0, count - 1);
}

/**
 * The largest scale, in whole percent, at which a row `natural` CSS px wide
 * fits in `available` CSS px. Rounds down so the scaled row never overflows.
 */
export function fitRowScale(available: number, natural: number, minScale = MIN_FIT_ROW_SCALE): number {
  if (natural <= 0 || available <= 0) return 1;
  // The epsilon keeps an exact fit (e.g. 347 / 369 * 0.94) from flooring a step low.
  const next = Math.floor((available / natural) * 100 + 1e-6) / 100;
  return Math.min(1, Math.max(minScale, next));
}

function setStyle(el: HTMLElement, property: "width" | "height" | "transform", value: string): void {
  if (el.style[property] !== value) el.style[property] = value;
}

/**
 * Shrinks a one-line row of controls as a whole — size, icons and gaps together
 * — when the phone is too narrow for it, so it scales down instead of wrapping.
 * Wide enough, it stays at its designed size. Re-fits when the room or the set
 * of controls changes (Pause appearing while the agent runs).
 *
 * A transform, never CSS `zoom`: WebKit reports a zoomed element's box divided
 * by its zoom, so a menu anchored to a button in the row opened far from it on
 * an iPhone (see `ScaledBox`). The row lays out at `room / scale` wide and is
 * scaled into the room; the frame takes the scaled height so nothing below
 * shifts. Layout sizes ignore transforms, so the measurements never feed back.
 * Its controls keep their touch targets (`growTouchTargets`), so a smaller
 * button is still as easy to hit.
 *
 * `hold` keeps the scale the row last fitted while its content is swapped in
 * place: dictation turns the new-chat row into one recording bar as wide as the
 * row, which would otherwise refit to full size and make the composer taller.
 *
 * `trackRem` is the least width the row is measured at, in rem (0: its own width):
 * a narrower row then scales as a row that wide would.
 */
export function useFitRowScale(
  frameRef: RefObject<HTMLElement | null>,
  rowRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  minScale: number = MIN_FIT_ROW_SCALE,
  hold = false,
  trackRem = 0,
): void {
  // Outlives the effect, so the run that puts the row on hold starts from the last fit.
  const scaleRef = useRef(1);
  useLayoutEffect(() => {
    const frame = frameRef.current;
    const row = rowRef.current;
    // Without layout (server render, a DOM-less test) there is nothing to fit.
    if (!frame || !row || typeof ResizeObserver === "undefined" || typeof getComputedStyle !== "function") return;
    let grown: HTMLElement[] = [];
    const reset = () => {
      releaseTouchTargets(grown);
      grown = [];
      setStyle(row, "width", "");
      setStyle(row, "transform", "");
      setStyle(frame, "height", "");
    };
    if (!enabled) {
      reset();
      return;
    }
    const fit = () => {
      const room = frame.clientWidth;
      const scale = hold
        ? scaleRef.current
        : fitRowScale(room, Math.max(naturalRowWidth(row), rowTrackPx(trackRem)), minScale);
      scaleRef.current = scale;
      if (scale === 1) {
        reset();
        return;
      }
      setStyle(row, "width", `${room / scale}px`);
      setStyle(row, "transform", `scale(${scale})`);
      setStyle(frame, "height", `${row.offsetHeight * scale}px`);
      releaseTouchTargets(grown);
      grown = growTouchTargets(row, scale);
    };
    row.style.transformOrigin = "left top";
    fit();
    const resize = new ResizeObserver(fit);
    resize.observe(frame);
    resize.observe(row);
    const mutation = new MutationObserver(fit);
    // Text too: a chip renamed in place (Agent → Human) changes the row's width without new nodes.
    mutation.observe(row, { childList: true, subtree: true, characterData: true });
    return () => {
      resize.disconnect();
      mutation.disconnect();
      reset();
      row.style.transformOrigin = "";
    };
  }, [frameRef, rowRef, enabled, minScale, hold, trackRem]);
}
