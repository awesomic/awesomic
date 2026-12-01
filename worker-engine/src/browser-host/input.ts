/**
 * Viewer input → CDP `Input.*` commands, and the accelerator denylist that
 * keeps both people and the agent from opening DevTools, new windows or
 * browser pages (chrome://, file pickers) that would escape the tab.
 */
import {
  BROWSER_MODIFIER,
  BROWSER_VIEWER_MESSAGE_MAX_BYTES,
  type BrowserViewerMessage,
} from "@/shared/browser-contract.ts";

export interface CdpCommand {
  method: string;
  params: Record<string, unknown>;
}

const CTRL_OR_META = BROWSER_MODIFIER.ctrl | BROWSER_MODIFIER.meta;
const MAX_TEXT = 4_096;
/** Any viewer message other than a file chooser answer. */
const MAX_INPUT_MESSAGE = 16_384;
const MAX_COORD = 20_000;

/**
 * True for browser accelerators no input may reach Chrome with: DevTools (F12,
 * Ctrl/Cmd+Shift+I/J/C), new tab/window/incognito (Ctrl/Cmd+N/T/W,
 * Ctrl/Cmd+Shift+N), browser pages or pickers a tab cannot show (Ctrl/Cmd+O
 * open file, U view-source, H history, J downloads, S save page, P print,
 * Ctrl/Cmd+Shift+O bookmarks, Ctrl/Cmd+Shift+Delete clear browsing data), and
 * Ctrl/Cmd+Shift+Q, which quits the browser.
 */
export function isDeniedAccelerator(key: string, code: string, modifiers: number): boolean {
  if (key === "F12" || code === "F12") return true;
  if ((modifiers & CTRL_OR_META) === 0) return false;
  const shift = (modifiers & BROWSER_MODIFIER.shift) !== 0;
  if (shift && (code === "Delete" || key === "Delete")) return true;
  const letter = code.startsWith("Key") ? code.slice(3).toUpperCase() : key.length === 1 ? key.toUpperCase() : "";
  if (!letter) return false;
  if (shift && ["I", "J", "C", "N", "O", "Q"].includes(letter)) return true;
  return ["N", "T", "W", "O", "U", "H", "J", "S", "P"].includes(letter);
}

/** Parses an agent `press` key like `Control+Shift+a` into key/code/modifiers, or null. */
export function parseKeyCombo(combo: string): { key: string; code: string; modifiers: number } | null {
  if (combo.length === 0 || combo.length > 64) return null;
  const parts = combo.split("+");
  const last = parts.pop();
  if (!last) return null;
  let modifiers = 0;
  for (const part of parts) {
    const bit = MODIFIER_NAMES[part];
    if (bit === undefined) return null;
    modifiers |= bit;
  }
  const code = keyToCode(last);
  if (!code) return null;
  return { key: last, code, modifiers };
}

const MODIFIER_NAMES: Record<string, number> = {
  Alt: BROWSER_MODIFIER.alt,
  Control: BROWSER_MODIFIER.ctrl,
  Ctrl: BROWSER_MODIFIER.ctrl,
  Meta: BROWSER_MODIFIER.meta,
  Cmd: BROWSER_MODIFIER.meta,
  Shift: BROWSER_MODIFIER.shift,
};

const NAMED_KEYS: Record<string, { code: string; vk: number; text?: string }> = {
  Backspace: { code: "Backspace", vk: 8 },
  Tab: { code: "Tab", vk: 9, text: "\t" },
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Shift: { code: "ShiftLeft", vk: 16 },
  Control: { code: "ControlLeft", vk: 17 },
  Alt: { code: "AltLeft", vk: 18 },
  Pause: { code: "Pause", vk: 19 },
  CapsLock: { code: "CapsLock", vk: 20 },
  Escape: { code: "Escape", vk: 27 },
  " ": { code: "Space", vk: 32, text: " " },
  Space: { code: "Space", vk: 32, text: " " },
  PageUp: { code: "PageUp", vk: 33 },
  PageDown: { code: "PageDown", vk: 34 },
  End: { code: "End", vk: 35 },
  Home: { code: "Home", vk: 36 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  Insert: { code: "Insert", vk: 45 },
  Delete: { code: "Delete", vk: 46 },
  Meta: { code: "MetaLeft", vk: 91 },
  ContextMenu: { code: "ContextMenu", vk: 93 },
};

const CODE_VK: Record<string, number> = {
  Semicolon: 186,
  Equal: 187,
  Comma: 188,
  Minus: 189,
  Period: 190,
  Slash: 191,
  Backquote: 192,
  BracketLeft: 219,
  Backslash: 220,
  BracketRight: 221,
  Quote: 222,
  NumpadMultiply: 106,
  NumpadAdd: 107,
  NumpadSubtract: 109,
  NumpadDecimal: 110,
  NumpadDivide: 111,
  NumpadEnter: 13,
};

function keyToCode(key: string): string | null {
  const named = NAMED_KEYS[key];
  if (named) return named.code;
  if (/^F([1-9]|1[0-2])$/.test(key)) return key;
  if (/^[a-zA-Z]$/.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  return null;
}

/** Windows virtual key code Chrome needs to act on Enter, Backspace, arrows, shortcuts. */
export function virtualKeyCode(key: string, code: string): number {
  const named = NAMED_KEYS[key];
  if (named) return named.vk;
  if (code.startsWith("Key") && code.length === 4) return code.charCodeAt(3);
  if (code.startsWith("Digit") && code.length === 6) return code.charCodeAt(5);
  if (code.startsWith("Numpad") && /^Numpad[0-9]$/.test(code)) return 96 + Number(code.slice(6));
  const fn = /^F([1-9]|1[0-2])$/.exec(code);
  if (fn?.[1]) return 111 + Number(fn[1]);
  const byCode = CODE_VK[code];
  if (byCode) return byCode;
  for (const value of Object.values(NAMED_KEYS)) if (value.code === code) return value.vk;
  return 0;
}

function keyText(key: string, modifiers: number, explicit?: string): string | undefined {
  if ((modifiers & CTRL_OR_META) !== 0) return undefined;
  if (explicit !== undefined) return explicit.slice(0, 16);
  if (key.length === 1) return key;
  return NAMED_KEYS[key]?.text;
}

export function keyEventCommands(
  event: "down" | "up",
  key: string,
  code: string,
  modifiers: number,
  text?: string,
): CdpCommand[] {
  const vk = virtualKeyCode(key, code);
  if (event === "up") {
    return [
      {
        method: "Input.dispatchKeyEvent",
        params: { type: "keyUp", key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk },
      },
    ];
  }
  const typed = keyText(key, modifiers, text);
  return [
    {
      method: "Input.dispatchKeyEvent",
      params: {
        type: typed ? "keyDown" : "rawKeyDown",
        key,
        code,
        modifiers,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        ...(typed ? { text: typed, unmodifiedText: typed } : {}),
      },
    },
  ];
}

const MOUSE_TYPES = { down: "mousePressed", up: "mouseReleased", move: "mouseMoved" } as const;
const BUTTON_BITS = { none: 0, left: 1, right: 2, middle: 4 } as const;
const TOUCH_TYPES = { start: "touchStart", move: "touchMove", end: "touchEnd", cancel: "touchCancel" } as const;

function clampCoord(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-MAX_COORD, Math.min(MAX_COORD, value));
}

function clampModifiers(value: number): number {
  return Number.isInteger(value) ? value & 15 : 0;
}

/**
 * CDP commands for one viewer input message. Messages that are not page input
 * (viewport, visible, navigation, dialogs, control) return null; a denied
 * accelerator returns an empty list.
 */
export function inputCommands(message: BrowserViewerMessage): CdpCommand[] | null {
  switch (message.type) {
    case "mouse": {
      const type = MOUSE_TYPES[message.event];
      const button = message.button;
      return [
        {
          method: "Input.dispatchMouseEvent",
          params: {
            type,
            x: clampCoord(message.x),
            y: clampCoord(message.y),
            button,
            buttons: message.event === "down" ? BUTTON_BITS[button] : 0,
            clickCount: Math.max(0, Math.min(3, Math.trunc(message.clicks) || 0)),
            modifiers: clampModifiers(message.modifiers),
          },
        },
      ];
    }
    case "wheel":
      return [
        {
          method: "Input.dispatchMouseEvent",
          params: {
            type: "mouseWheel",
            x: clampCoord(message.x),
            y: clampCoord(message.y),
            deltaX: clampCoord(message.dx),
            deltaY: clampCoord(message.dy),
            modifiers: clampModifiers(message.modifiers),
          },
        },
      ];
    case "key": {
      const modifiers = clampModifiers(message.modifiers);
      if (isDeniedAccelerator(message.key, message.code, modifiers)) return [];
      return keyEventCommands(message.event, message.key, message.code, modifiers, message.text);
    }
    case "text":
      if (message.text.length === 0) return [];
      return [{ method: "Input.insertText", params: { text: message.text.slice(0, MAX_TEXT) } }];
    case "ime":
      return [
        {
          method: "Input.imeSetComposition",
          params: {
            text: message.text.slice(0, MAX_TEXT),
            selectionStart: Math.max(0, Math.trunc(message.selection_start) || 0),
            selectionEnd: Math.max(0, Math.trunc(message.selection_end) || 0),
          },
        },
      ];
    case "touch": {
      const type = TOUCH_TYPES[message.event];
      const points =
        message.event === "end" || message.event === "cancel"
          ? []
          : message.points
              .slice(0, 5)
              .map((point) => ({ x: clampCoord(point.x), y: clampCoord(point.y), id: Math.trunc(point.id) || 0 }));
      return [{ method: "Input.dispatchTouchEvent", params: { type, touchPoints: points } }];
    }
    default:
      return null;
  }
}

/**
 * Whether a viewer message counts as the person taking control: the "Take over"
 * button and real input. A pointer move (hover) does not.
 */
export function isControlInput(message: BrowserViewerMessage): boolean {
  switch (message.type) {
    case "mouse":
      return message.event !== "move";
    case "take_over":
    case "wheel":
    case "key":
    case "text":
    case "ime":
    case "touch":
    case "navigate":
    case "history":
      return true;
    default:
      return false;
  }
}

// ── Parsing (the stream socket is a process boundary) ───────────────────────

type Raw = Record<string, unknown>;

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function oneOf<T extends string>(value: unknown, members: readonly T[]): T | null {
  return typeof value === "string" && (members as readonly string[]).includes(value) ? (value as T) : null;
}

function shortString(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length <= max ? value : null;
}

/** One viewer text message, validated field by field; anything malformed is null. */
export function parseViewerMessage(text: string): BrowserViewerMessage | null {
  if (text.length > BROWSER_VIEWER_MESSAGE_MAX_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // A viewer that sends non-JSON gets nothing done; the socket stays open.
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const m = raw as Raw;
  // Only a file chooser answer carries file bytes; every other message is small.
  if (m.type !== "file_chooser_answer" && text.length > MAX_INPUT_MESSAGE) return null;
  switch (m.type) {
    case "viewport": {
      const width = num(m.width);
      const height = num(m.height);
      const dpr = num(m.dpr);
      const kind = oneOf(m.kind, ["desktop", "phone"] as const);
      if (width === null || height === null || dpr === null || !kind) return null;
      return { type: "viewport", width, height, dpr, kind };
    }
    case "visible":
      return typeof m.value === "boolean" ? { type: "visible", value: m.value } : null;
    case "mouse": {
      const event = oneOf(m.event, ["down", "up", "move"] as const);
      const button = oneOf(m.button, ["left", "middle", "right", "none"] as const);
      const x = num(m.x);
      const y = num(m.y);
      if (!event || !button || x === null || y === null) return null;
      return { type: "mouse", event, x, y, button, clicks: num(m.clicks) ?? 0, modifiers: num(m.modifiers) ?? 0 };
    }
    case "wheel": {
      const x = num(m.x);
      const y = num(m.y);
      const dx = num(m.dx);
      const dy = num(m.dy);
      if (x === null || y === null || dx === null || dy === null) return null;
      return { type: "wheel", x, y, dx, dy, modifiers: num(m.modifiers) ?? 0 };
    }
    case "key": {
      const event = oneOf(m.event, ["down", "up"] as const);
      const key = shortString(m.key, 32);
      const code = shortString(m.code, 32);
      if (!event || key === null || code === null) return null;
      const keyText = m.text === undefined ? undefined : shortString(m.text, 16);
      if (keyText === null) return null;
      return { type: "key", event, key, code, modifiers: num(m.modifiers) ?? 0, ...(keyText ? { text: keyText } : {}) };
    }
    case "text": {
      const value = shortString(m.text, MAX_TEXT);
      return value === null ? null : { type: "text", text: value };
    }
    case "ime": {
      const value = shortString(m.text, MAX_TEXT);
      if (value === null) return null;
      return {
        type: "ime",
        text: value,
        selection_start: num(m.selection_start) ?? 0,
        selection_end: num(m.selection_end) ?? 0,
      };
    }
    case "touch": {
      const event = oneOf(m.event, ["start", "move", "end", "cancel"] as const);
      if (!event || !Array.isArray(m.points) || m.points.length > 10) return null;
      const points: Array<{ x: number; y: number; id: number }> = [];
      for (const point of m.points) {
        if (typeof point !== "object" || point === null) return null;
        const p = point as Raw;
        const x = num(p.x);
        const y = num(p.y);
        const id = num(p.id);
        if (x === null || y === null || id === null) return null;
        points.push({ x, y, id });
      }
      return { type: "touch", event, points };
    }
    case "navigate": {
      const url = shortString(m.url, 8_192);
      return url === null ? null : { type: "navigate", url };
    }
    case "history": {
      const action = oneOf(m.action, ["back", "forward", "reload", "stop"] as const);
      return action ? { type: "history", action } : null;
    }
    case "dialog_answer": {
      if (typeof m.accept !== "boolean") return null;
      const promptText = m.prompt_text === undefined ? undefined : shortString(m.prompt_text, MAX_TEXT);
      if (promptText === null) return null;
      return {
        type: "dialog_answer",
        accept: m.accept,
        ...(promptText !== undefined ? { prompt_text: promptText } : {}),
      };
    }
    case "take_over":
      return { type: "take_over" };
    case "give_back":
      return { type: "give_back" };
    case "file_chooser_answer": {
      if (!Array.isArray(m.files)) return null;
      const files: Array<{ name: string; mime: string; data_base64: string }> = [];
      for (const file of m.files) {
        if (typeof file !== "object" || file === null) return null;
        const f = file as Raw;
        const name = shortString(f.name, 1_024);
        const mime = shortString(f.mime ?? "", 255);
        if (name === null || mime === null || typeof f.data_base64 !== "string") return null;
        files.push({ name, mime, data_base64: f.data_base64 });
      }
      return { type: "file_chooser_answer", files };
    }
    case "slow": {
      const behind = num(m.behind_ms);
      return behind === null ? null : { type: "slow", behind_ms: behind };
    }
    default:
      return null;
  }
}

/**
 * Sends a tab's input commands to Chrome, collapsing pointer moves: while one
 * `mouseMoved` is in flight, later moves replace a single held move, so a fast
 * pointer never queues stale positions ahead of the frame the person waits for.
 * Any other command first flushes the held move, so a click or key never lands
 * before the move that preceded it.
 */
export class PointerMoveCoalescer {
  private movesInFlight = 0;
  private heldMove: CdpCommand | null = null;

  constructor(private readonly send: (command: CdpCommand) => Promise<unknown>) {}

  dispatch(command: CdpCommand): void {
    if (command.params.type === "mouseMoved") {
      if (this.movesInFlight > 0) {
        this.heldMove = command;
        return;
      }
      this.sendMove(command);
      return;
    }
    this.flush();
    this.send(command).catch(() => undefined);
  }

  private flush(): void {
    const held = this.heldMove;
    this.heldMove = null;
    if (held) this.sendMove(held);
  }

  private sendMove(command: CdpCommand): void {
    this.movesInFlight += 1;
    this.send(command)
      .catch(() => undefined)
      .finally(() => {
        this.movesInFlight -= 1;
        if (this.movesInFlight === 0) this.flush();
      });
  }
}
