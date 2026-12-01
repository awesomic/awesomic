import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { resolveAgentViewPanelItems } from "../agent-view-items";
import { chatViewShortcutLabel, useChatViewShortcuts } from "../chat-view-shortcuts";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const VIEWS = resolveAgentViewPanelItems({ showApp: true, showServer: false, showVideo: true, showSettings: true });

let root: Root | null = null;
let win: Window | null = null;
let toggled: string[] = [];

function Harness() {
  useChatViewShortcuts(true, VIEWS, (mode) => toggled.push(mode));
  return null;
}

function onPlatform(userAgent: string) {
  Object.defineProperty(globalThis, "navigator", { value: { userAgent }, configurable: true });
}

async function mount() {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement });
  win = window as unknown as Window;
  root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () => root?.render(<Harness />));
}

type Chord = { ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altGraph?: boolean };

/** Dispatches a keydown on the window as Chromium reports it; returns whether it was prevented. */
function press(code: string, chord: Chord): boolean {
  if (!win) throw new Error("not mounted");
  const event = new win.Event("keydown", { cancelable: true }) as unknown as KeyboardEvent;
  Object.assign(event, {
    code,
    ctrlKey: Boolean(chord.ctrlKey),
    altKey: Boolean(chord.altKey),
    metaKey: Boolean(chord.metaKey),
    shiftKey: Boolean(chord.shiftKey),
    getModifierState: (name: string) => name === "AltGraph" && Boolean(chord.altGraph),
  });
  win.dispatchEvent(event);
  return event.defaultPrevented;
}

describe("useChatViewShortcuts", () => {
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    toggled = [];
    if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
  });

  test("AltGr+2 is ignored and left to type @; Ctrl+Alt+2 opens Preview", async () => {
    onPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    await mount();
    // Chromium on Windows reports AltGr as Ctrl+Alt plus the AltGraph modifier.
    expect(press("Digit2", { ctrlKey: true, altKey: true, altGraph: true })).toBe(false);
    expect(press("Digit3", { ctrlKey: true, altKey: true, altGraph: true })).toBe(false);
    expect(toggled).toEqual([]);

    expect(press("Digit2", { ctrlKey: true, altKey: true })).toBe(true);
    expect(toggled).toEqual(["preview"]);
  });

  test("off Apple only Ctrl+Alt counts", async () => {
    onPlatform("Mozilla/5.0 (X11; Linux x86_64)");
    await mount();
    expect(press("Digit1", { metaKey: true, altKey: true })).toBe(false);
    expect(press("Digit1", { ctrlKey: true, metaKey: true, altKey: true })).toBe(false);
    expect(press("Digit1", { ctrlKey: true, altKey: true, shiftKey: true })).toBe(false);
    expect(press("Digit1", { ctrlKey: true })).toBe(false);
    expect(press("KeyA", { ctrlKey: true, altKey: true })).toBe(false);
    expect(toggled).toEqual([]);
    expect(press("Digit1", { ctrlKey: true, altKey: true })).toBe(true);
    expect(toggled).toEqual(["files"]);
    expect(chatViewShortcutLabel("preview")).toBe("Ctrl+Alt+2");
  });

  test("the digits the panels already had stay where they were, and Server has none", () => {
    onPlatform("Mozilla/5.0 (X11; Linux x86_64)");
    // The old rail's order is the contract: files 1, preview 2, app 3, video 4,
    // settings 5, skills 6. Server is a new panel and takes no digit, so no
    // panel that already had one loses it.
    expect(chatViewShortcutLabel("files")).toBe("Ctrl+Alt+1");
    expect(chatViewShortcutLabel("preview")).toBe("Ctrl+Alt+2");
    expect(chatViewShortcutLabel("app")).toBe("Ctrl+Alt+3");
    expect(chatViewShortcutLabel("video")).toBe("Ctrl+Alt+4");
    expect(chatViewShortcutLabel("settings")).toBe("Ctrl+Alt+5");
    expect(chatViewShortcutLabel("skills")).toBe("Ctrl+Alt+6");
    expect(chatViewShortcutLabel("server")).toBeNull();
  });

  test("on Apple only ⌥⌘ counts", async () => {
    onPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    await mount();
    expect(press("Digit2", { ctrlKey: true, altKey: true })).toBe(false);
    expect(press("Digit2", { ctrlKey: true, metaKey: true, altKey: true })).toBe(false);
    expect(toggled).toEqual([]);
    expect(press("Digit2", { metaKey: true, altKey: true })).toBe(true);
    expect(toggled).toEqual(["preview"]);
    expect(chatViewShortcutLabel("preview")).toBe("⌥⌘2");
  });
});
