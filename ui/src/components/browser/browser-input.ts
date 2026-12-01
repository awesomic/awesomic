import { BROWSER_MODIFIER, type BrowserViewerMessage } from "../../lib/browser-contract";

/**
 * Pure mapping from the viewer's DOM input to the stream's input messages.
 * The viewport component only wires events to these functions, so every rule
 * about what reaches the remote page (and what stays with Awesomic) lives here.
 */

/** The "Take over" button: the person takes the tab from the agent until they give it back. */
export const takeOverMessage = (): BrowserViewerMessage => ({ type: "take_over" });

type ModifierSource = { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean };

export function modifierBits(event: ModifierSource): number {
  return (
    (event.altKey ? BROWSER_MODIFIER.alt : 0) |
    (event.ctrlKey ? BROWSER_MODIFIER.ctrl : 0) |
    (event.metaKey ? BROWSER_MODIFIER.meta : 0) |
    (event.shiftKey ? BROWSER_MODIFIER.shift : 0)
  );
}

type ShortcutSource = ModifierSource & { key: string; code: string };

const SHELL_LETTERS = new Set(["k", "t", "w", "l"]);

/**
 * Awesomic's own shortcuts: Cmd/Ctrl+K (launcher), T, W, L and Shift+[ / ]
 * (switch tabs). They stay with the app even while the page has focus.
 */
export function isShellShortcut(event: ShortcutSource): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return false;
  if (event.shiftKey && (event.code === "BracketLeft" || event.code === "BracketRight")) return true;
  return !event.shiftKey && SHELL_LETTERS.has(event.key.toLowerCase());
}

type KeySource = ShortcutSource & { isComposing?: boolean; keyCode?: number };

/**
 * What a keydown/keyup does:
 * - `shell`: leave it alone so it bubbles to the app's own shortcut handlers;
 * - `native`: let the hidden text field take it (IME composition, phone
 *   keyboards that only report "Unidentified"); the input events carry the text;
 * - a message: send it and keep the browser from acting on the key itself.
 */
export function keyAction(
  event: KeySource,
  phase: "down" | "up",
): { kind: "shell" } | { kind: "native" } | { kind: "send"; message: BrowserViewerMessage } {
  if (isShellShortcut(event)) return { kind: "shell" };
  if (event.isComposing || event.key === "Process" || event.key === "Unidentified" || event.keyCode === 229)
    return { kind: "native" };
  const modifiers = modifierBits(event);
  // A printable key without a command modifier types its character on the page.
  const printable = event.key.length === 1 && !event.ctrlKey && !event.metaKey;
  const message: BrowserViewerMessage = {
    type: "key",
    event: phase,
    key: event.key,
    code: event.code,
    modifiers,
    ...(phase === "down" && printable ? { text: event.key } : {}),
  };
  return { kind: "send", message };
}

/** The non-empty content the hidden text field always holds, so Backspace has something to delete. */
export const INPUT_SENTINEL = " ";

/**
 * What one `input` event on the hidden text field means. Phone keyboards report
 * typing only as input events, and Backspace on an empty field fires none at all,
 * which is why the field keeps a sentinel character.
 */
export function textInputMessages(inputType: string, data: string | null, value: string): BrowserViewerMessage[] {
  if (inputType === "deleteContentBackward" || (value.length < INPUT_SENTINEL.length && !data)) {
    return backspaceMessages();
  }
  if (inputType === "insertLineBreak" || inputType === "insertParagraph") return enterMessages();
  const typed = data ?? value.replaceAll(INPUT_SENTINEL, "");
  return typed ? [{ type: "text", text: typed }] : [];
}

function pressMessages(key: string, code: string): BrowserViewerMessage[] {
  return [
    { type: "key", event: "down", key, code, modifiers: 0 },
    { type: "key", event: "up", key, code, modifiers: 0 },
  ];
}

const backspaceMessages = () => pressMessages("Backspace", "Backspace");
const enterMessages = (): BrowserViewerMessage[] => [
  { type: "key", event: "down", key: "Enter", code: "Enter", modifiers: 0, text: "\r" },
  { type: "key", event: "up", key: "Enter", code: "Enter", modifiers: 0 },
];

/** The phone key row's keys and the messages each sends. */
export const PHONE_KEYS = [
  { id: "Escape", label: "Esc", name: "Escape", code: "Escape" },
  { id: "Tab", label: "Tab", name: "Tab", code: "Tab" },
  { id: "Backspace", label: "⌫", name: "Delete", code: "Backspace" },
  { id: "Enter", label: "Enter", name: "Enter", code: "Enter" },
  { id: "ArrowLeft", label: "←", name: "Left arrow", code: "ArrowLeft" },
  { id: "ArrowRight", label: "→", name: "Right arrow", code: "ArrowRight" },
] as const;

export function phoneKeyMessages(key: (typeof PHONE_KEYS)[number], sticky: { shift: boolean; ctrl: boolean }) {
  const modifiers = (sticky.shift ? BROWSER_MODIFIER.shift : 0) | (sticky.ctrl ? BROWSER_MODIFIER.ctrl : 0);
  const text = key.id === "Enter" ? "\r" : key.id === "Tab" && !modifiers ? "\t" : undefined;
  const down: BrowserViewerMessage = {
    type: "key",
    event: "down",
    key: key.id,
    code: key.code,
    modifiers,
    ...(text ? { text } : {}),
  };
  const up: BrowserViewerMessage = { type: "key", event: "up", key: key.id, code: key.code, modifiers };
  return [down, up];
}

/** A character typed while sticky Shift/Ctrl is on goes as a key press with those modifiers. */
export function stickyTextMessages(text: string, sticky: { shift: boolean; ctrl: boolean }): BrowserViewerMessage[] {
  if (!sticky.ctrl && !sticky.shift) return [{ type: "text", text }];
  const modifiers = (sticky.shift ? BROWSER_MODIFIER.shift : 0) | (sticky.ctrl ? BROWSER_MODIFIER.ctrl : 0);
  return Array.from(text).flatMap((char): BrowserViewerMessage[] => {
    const key = sticky.shift ? char.toUpperCase() : char;
    const code = /^[a-z]$/i.test(char) ? `Key${char.toUpperCase()}` : "";
    return [
      { type: "key", event: "down", key, code, modifiers, ...(sticky.ctrl ? {} : { text: key }) },
      { type: "key", event: "up", key, code, modifiers },
    ];
  });
}

type Rect = { left: number; top: number; width: number; height: number };
export type ViewportSize = { width: number; height: number };

/** A client point in the remote page's CSS pixels, clamped into the page. */
export function mapPoint(clientX: number, clientY: number, rect: Rect, viewport: ViewportSize) {
  const scaleX = rect.width > 0 ? viewport.width / rect.width : 1;
  const scaleY = rect.height > 0 ? viewport.height / rect.height : 1;
  const x = Math.min(Math.max((clientX - rect.left) * scaleX, 0), Math.max(viewport.width - 1, 0));
  const y = Math.min(Math.max((clientY - rect.top) * scaleY, 0), Math.max(viewport.height - 1, 0));
  return { x: Math.round(x), y: Math.round(y) };
}

const MOUSE_BUTTONS = ["left", "middle", "right"] as const;

export function mouseButton(button: number): "left" | "middle" | "right" | "none" {
  return MOUSE_BUTTONS[button] ?? "none";
}

/** Wheel deltas in pixels, whatever unit the device reported. */
export function wheelPixels(event: { deltaX: number; deltaY: number; deltaMode: number }, pageHeight: number) {
  const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? pageHeight : 1;
  return { dx: event.deltaX * factor, dy: event.deltaY * factor };
}

// ── Touch ───────────────────────────────────────────────────────────────────

/** A finger that moves less than this is still a tap. */
const TAP_SLOP_PX = 16;
/** A finger has to move this far before the page scrolls. */
const SCROLL_SLOP_PX = 22;
/** Scrolling sends at most one wheel message per this many ms. */
export const SCROLL_INTERVAL_MS = 70;
/** Holding a finger still this long is a right click. */
export const LONG_PRESS_MS = 550;

type TouchOutput =
  | { kind: "click"; x: number; y: number; button: "left" | "right" }
  | { kind: "wheel"; x: number; y: number; dx: number; dy: number };

/**
 * One finger's gesture: tap on lift, scroll after the scroll slop (wheel
 * messages, throttled), long press to right click. Points are already in page
 * pixels; time is passed in so the rules can be tested.
 */
export class TouchGesture {
  private start: { x: number; y: number; at: number } | null = null;
  private last = { x: 0, y: 0 };
  private mode: "pending" | "scroll" | "pressed" | "cancelled" = "pending";
  private pendingDx = 0;
  private pendingDy = 0;
  private lastWheelAt = 0;

  begin(x: number, y: number, at: number): void {
    this.start = { x, y, at };
    this.last = { x, y };
    this.mode = "pending";
    this.pendingDx = 0;
    this.pendingDy = 0;
    this.lastWheelAt = 0;
  }

  /** A second finger, or the system taking the touch: nothing fires for this gesture. */
  cancel(): void {
    this.mode = "cancelled";
    this.start = null;
  }

  move(x: number, y: number, at: number): TouchOutput | null {
    if (!this.start || this.mode === "cancelled" || this.mode === "pressed") return null;
    const dist = Math.hypot(x - this.start.x, y - this.start.y);
    if (this.mode === "pending") {
      // Between the tap slop and the scroll slop it is neither: no tap on lift, no scroll yet.
      if (dist < SCROLL_SLOP_PX) {
        this.last = { x, y };
        return null;
      }
      this.mode = "scroll";
      this.last = { x: this.start.x, y: this.start.y };
    }
    // Dragging content up scrolls the page down.
    this.pendingDx += this.last.x - x;
    this.pendingDy += this.last.y - y;
    this.last = { x, y };
    if (at - this.lastWheelAt < SCROLL_INTERVAL_MS) return null;
    return this.flushWheel(at);
  }

  private flushWheel(at: number): TouchOutput | null {
    if (!this.pendingDx && !this.pendingDy) return null;
    const out: TouchOutput = { kind: "wheel", x: this.last.x, y: this.last.y, dx: this.pendingDx, dy: this.pendingDy };
    this.pendingDx = 0;
    this.pendingDy = 0;
    this.lastWheelAt = at;
    return out;
  }

  /** Called on a timer while the finger rests; returns the right click once it is due. */
  poll(at: number): TouchOutput | null {
    if (!this.start || this.mode !== "pending") return null;
    const dist = Math.hypot(this.last.x - this.start.x, this.last.y - this.start.y);
    if (dist >= TAP_SLOP_PX || at - this.start.at < LONG_PRESS_MS) return null;
    this.mode = "pressed";
    return { kind: "click", x: this.start.x, y: this.start.y, button: "right" };
  }

  end(x: number, y: number, at: number): TouchOutput | null {
    if (!this.start) return null;
    const start = this.start;
    const mode = this.mode;
    this.start = null;
    if (mode === "scroll") {
      this.pendingDx += this.last.x - x;
      this.pendingDy += this.last.y - y;
      this.last = { x, y };
      return this.flushWheel(at);
    }
    if (mode !== "pending") return null;
    if (Math.hypot(x - start.x, y - start.y) >= TAP_SLOP_PX) return null;
    if (at - start.at >= LONG_PRESS_MS) return { kind: "click", x: start.x, y: start.y, button: "right" };
    return { kind: "click", x: start.x, y: start.y, button: "left" };
  }
}

/** The mouse messages one touch click becomes. */
export function clickMessages(x: number, y: number, button: "left" | "right"): BrowserViewerMessage[] {
  return [
    { type: "mouse", event: "move", x, y, button: "none", clicks: 0, modifiers: 0 },
    { type: "mouse", event: "down", x, y, button, clicks: 1, modifiers: 0 },
    { type: "mouse", event: "up", x, y, button, clicks: 1, modifiers: 0 },
  ];
}
