/**
 * What a kept-alive tab stops running while it is hidden.
 *
 * A hidden `Activity` only sets `display: none`: its effects pause, but media
 * keeps playing and every embedded frame keeps executing its own document —
 * a site preview's animations, an app view's timers, an artifact's scripts.
 * So a tab's box pauses its media as soon as it hides, and once it has stayed
 * hidden for {@link HIDDEN_FRAME_RELEASE_MS} it unloads its frames' documents,
 * keeping only the `src`/`srcdoc` that loads them again when the tab is shown.
 * A quick switch away and back reloads nothing.
 *
 * A frame marked {@link KEEP_FRAME_RUNNING_ATTR} is left alone: a web tab's
 * frame may have navigated somewhere its `src` no longer says, and that
 * cross-origin place cannot be read back, so unloading it would lose the page
 * the user was on. The live browser view needs nothing here: its stream is an
 * effect, which a hidden `Activity` already closes.
 */

export const HIDDEN_FRAME_RELEASE_MS = 30_000;
export const KEEP_FRAME_RUNNING_ATTR = "data-keep-running-hidden";
const RELEASED_SRC = "about:blank";

interface ReleasedFrame {
  frame: HTMLIFrameElement;
  src: string | null;
  srcdoc: string | null;
}

/** Unloads every frame's document in `box`, returning what loads each one again. */
export function releaseFrames(box: ParentNode): ReleasedFrame[] {
  const released: ReleasedFrame[] = [];
  for (const frame of box.querySelectorAll<HTMLIFrameElement>("iframe")) {
    if (frame.hasAttribute(KEEP_FRAME_RUNNING_ATTR)) continue;
    const src = frame.getAttribute("src");
    const srcdoc = frame.getAttribute("srcdoc");
    if (srcdoc === null && (src === null || src === RELEASED_SRC)) continue;
    // `srcdoc` wins over `src`, so it goes first; pointing `src` at a blank page then unloads the rest.
    frame.removeAttribute("srcdoc");
    frame.setAttribute("src", RELEASED_SRC);
    released.push({ frame, src, srcdoc });
  }
  return released;
}

/**
 * Loads released frames again. A frame React re-pointed while hidden (a new
 * `src` or `srcdoc`) already shows its new document and keeps it: only a frame
 * still exactly as released gets its old document back.
 */
export function restoreFrames(released: readonly ReleasedFrame[]): void {
  for (const { frame, src, srcdoc } of released) {
    const srcUntouched = frame.getAttribute("src") === RELEASED_SRC;
    if (srcUntouched && !frame.hasAttribute("srcdoc")) {
      if (src === null) frame.removeAttribute("src");
      else frame.setAttribute("src", src);
      if (srcdoc !== null) frame.setAttribute("srcdoc", srcdoc);
    } else if (srcUntouched && src === null) {
      // A new `srcdoc` arrived over the placeholder `src` this module set: drop the placeholder.
      frame.removeAttribute("src");
    }
  }
}

const hiddenBoxes = new WeakMap<
  HTMLElement,
  { timer: ReturnType<typeof setTimeout> | null; released: ReleasedFrame[] }
>();

/**
 * Ref for a tab's box. React detaches a hidden `Activity`'s refs, which runs
 * the returned cleanup: media pauses then, frames unload later. Showing the tab
 * attaches the ref again, which cancels a pending unload or reloads the frames.
 * Media is not resumed: the user presses play.
 */
export function pauseWhenHidden(box: HTMLElement | null): (() => void) | undefined {
  if (!box) return undefined;
  const hidden = hiddenBoxes.get(box);
  if (hidden) {
    hiddenBoxes.delete(box);
    if (hidden.timer) clearTimeout(hidden.timer);
    restoreFrames(hidden.released);
  }
  return () => {
    for (const media of box.querySelectorAll<HTMLMediaElement>("video, audio")) media.pause();
    const entry = { timer: null as ReturnType<typeof setTimeout> | null, released: [] as ReleasedFrame[] };
    entry.timer = setTimeout(() => {
      entry.timer = null;
      // An unmounted tab's frames are gone with it.
      if (box.isConnected) entry.released = releaseFrames(box);
    }, HIDDEN_FRAME_RELEASE_MS);
    hiddenBoxes.set(box, entry);
  };
}
