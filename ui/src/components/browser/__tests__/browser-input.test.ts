import { describe, expect, test } from "bun:test";
import { BROWSER_MODIFIER } from "../../../lib/browser-contract";
import {
  clickMessages,
  INPUT_SENTINEL,
  isShellShortcut,
  keyAction,
  LONG_PRESS_MS,
  mapPoint,
  modifierBits,
  mouseButton,
  PHONE_KEYS,
  phoneKeyMessages,
  SCROLL_INTERVAL_MS,
  stickyTextMessages,
  TouchGesture,
  takeOverMessage,
  textInputMessages,
  wheelPixels,
} from "../browser-input";

const NO_MODS = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
const key = (k: string, code: string, mods: Partial<typeof NO_MODS> = {}, extra: Record<string, unknown> = {}) => ({
  ...NO_MODS,
  ...mods,
  key: k,
  code,
  ...extra,
});

describe("take over", () => {
  test("is its own message, never a pointer move", () => {
    expect(takeOverMessage()).toEqual({ type: "take_over" });
  });
});

describe("modifier bits", () => {
  test("match CDP Input modifiers", () => {
    expect(modifierBits(NO_MODS)).toBe(0);
    expect(modifierBits({ ...NO_MODS, altKey: true, shiftKey: true })).toBe(
      BROWSER_MODIFIER.alt | BROWSER_MODIFIER.shift,
    );
    expect(modifierBits({ ...NO_MODS, ctrlKey: true, metaKey: true })).toBe(6);
  });
});

describe("shell shortcuts bubble to the app", () => {
  test.each([
    ["k", "KeyK", { metaKey: true }],
    ["K", "KeyK", { ctrlKey: true }],
    ["t", "KeyT", { metaKey: true }],
    ["w", "KeyW", { metaKey: true }],
    ["l", "KeyL", { ctrlKey: true }],
    ["{", "BracketLeft", { metaKey: true, shiftKey: true }],
    ["}", "BracketRight", { ctrlKey: true, shiftKey: true }],
  ] as const)("%s with %o stays with Awesomic", (k, code, mods) => {
    expect(isShellShortcut(key(k, code, mods))).toBe(true);
    expect(keyAction(key(k, code, mods), "down")).toEqual({ kind: "shell" });
  });

  test("everything else goes to the page", () => {
    expect(isShellShortcut(key("a", "KeyA", { metaKey: true }))).toBe(false);
    expect(isShellShortcut(key("k", "KeyK"))).toBe(false);
    expect(isShellShortcut(key("k", "KeyK", { metaKey: true, altKey: true }))).toBe(false);
    expect(isShellShortcut(key("[", "BracketLeft", { metaKey: true }))).toBe(false);
    expect(isShellShortcut(key("L", "KeyL", { metaKey: true, shiftKey: true }))).toBe(false);
  });
});

describe("key mapping", () => {
  test("a printable key types its character on keydown only", () => {
    expect(keyAction(key("a", "KeyA"), "down")).toEqual({
      kind: "send",
      message: { type: "key", event: "down", key: "a", code: "KeyA", modifiers: 0, text: "a" },
    });
    expect(keyAction(key("a", "KeyA"), "up")).toEqual({
      kind: "send",
      message: { type: "key", event: "up", key: "a", code: "KeyA", modifiers: 0 },
    });
  });

  test("a command chord carries modifiers and no text", () => {
    const action = keyAction(key("a", "KeyA", { metaKey: true }), "down");
    expect(action).toEqual({
      kind: "send",
      message: { type: "key", event: "down", key: "a", code: "KeyA", modifiers: BROWSER_MODIFIER.meta },
    });
  });

  test("named keys go as keys", () => {
    const action = keyAction(key("Backspace", "Backspace"), "down");
    expect(action.kind).toBe("send");
    if (action.kind === "send") expect(action.message).toMatchObject({ key: "Backspace" });
  });

  test("IME and phone keyboards are left to the text field", () => {
    expect(keyAction(key("Process", "KeyA"), "down")).toEqual({ kind: "native" });
    expect(keyAction(key("Unidentified", ""), "down")).toEqual({ kind: "native" });
    expect(keyAction(key("a", "KeyA", {}, { isComposing: true }), "down")).toEqual({ kind: "native" });
    expect(keyAction(key("a", "", {}, { keyCode: 229 }), "down")).toEqual({ kind: "native" });
  });
});

describe("hidden text field", () => {
  test("keeps a non-empty sentinel so Backspace is visible", () => {
    expect(INPUT_SENTINEL.length).toBeGreaterThan(0);
  });

  test("deleting the sentinel is a Backspace", () => {
    const messages = textInputMessages("deleteContentBackward", null, "");
    expect(messages.map((message) => message.type === "key" && `${message.event}:${message.key}`)).toEqual([
      "down:Backspace",
      "up:Backspace",
    ]);
  });

  test("an emptied field without an input type still reads as Backspace", () => {
    expect(textInputMessages("", null, "")[0]).toMatchObject({ type: "key", key: "Backspace" });
  });

  test("typed text goes as text", () => {
    expect(textInputMessages("insertText", "hé", `${INPUT_SENTINEL}hé`)).toEqual([{ type: "text", text: "hé" }]);
    expect(textInputMessages("insertReplacementText", null, `${INPUT_SENTINEL}word`)).toEqual([
      { type: "text", text: "word" },
    ]);
  });

  test("a line break is Enter", () => {
    expect(textInputMessages("insertLineBreak", null, INPUT_SENTINEL)[0]).toMatchObject({ key: "Enter", text: "\r" });
  });
});

describe("phone key row", () => {
  test("lists the keys a phone keyboard lacks", () => {
    expect(PHONE_KEYS.map((item) => item.id)).toEqual([
      "Escape",
      "Tab",
      "Backspace",
      "Enter",
      "ArrowLeft",
      "ArrowRight",
    ]);
  });

  test("sticky modifiers apply to the key", () => {
    const left = PHONE_KEYS.find((item) => item.id === "ArrowLeft");
    if (!left) throw new Error("missing key");
    const [down, up] = phoneKeyMessages(left, { shift: true, ctrl: false });
    expect(down).toMatchObject({ event: "down", key: "ArrowLeft", modifiers: BROWSER_MODIFIER.shift });
    expect(up).toMatchObject({ event: "up", key: "ArrowLeft" });
  });

  test("sticky Ctrl turns typed text into a chord", () => {
    expect(stickyTextMessages("a", { shift: false, ctrl: true })[0]).toEqual({
      type: "key",
      event: "down",
      key: "a",
      code: "KeyA",
      modifiers: BROWSER_MODIFIER.ctrl,
    });
    expect(stickyTextMessages("a", { shift: false, ctrl: false })).toEqual([{ type: "text", text: "a" }]);
  });
});

describe("pointer mapping", () => {
  test("maps client points into page pixels and clamps", () => {
    const rect = { left: 100, top: 50, width: 400, height: 300 };
    expect(mapPoint(300, 200, rect, { width: 800, height: 600 })).toEqual({ x: 400, y: 300 });
    expect(mapPoint(0, 0, rect, { width: 800, height: 600 })).toEqual({ x: 0, y: 0 });
    expect(mapPoint(9999, 9999, rect, { width: 800, height: 600 })).toEqual({ x: 799, y: 599 });
  });

  test("buttons and wheel units", () => {
    expect([0, 1, 2, 3].map(mouseButton)).toEqual(["left", "middle", "right", "none"]);
    expect(wheelPixels({ deltaX: 0, deltaY: 3, deltaMode: 1 }, 800)).toEqual({ dx: 0, dy: 48 });
    expect(wheelPixels({ deltaX: 0, deltaY: 1, deltaMode: 2 }, 800)).toEqual({ dx: 0, dy: 800 });
  });

  test("a touch click is move, down, up", () => {
    expect(clickMessages(5, 6, "right").map((message) => message.type === "mouse" && message.event)).toEqual([
      "move",
      "down",
      "up",
    ]);
  });
});

describe("touch gestures", () => {
  test("a still finger lifted quickly is a tap", () => {
    const gesture = new TouchGesture();
    gesture.begin(100, 100, 0);
    expect(gesture.move(105, 104, 50)).toBeNull();
    expect(gesture.end(105, 104, 120)).toEqual({ kind: "click", x: 100, y: 100, button: "left" });
  });

  test("past the 16 px tap slop it is no tap, and before 22 px no scroll", () => {
    const gesture = new TouchGesture();
    gesture.begin(100, 100, 0);
    expect(gesture.move(118, 100, 30)).toBeNull();
    expect(gesture.end(118, 100, 60)).toBeNull();
  });

  test("past the 22 px scroll slop it scrolls, at most once per 70 ms", () => {
    const gesture = new TouchGesture();
    gesture.begin(100, 200, 0);
    const first = gesture.move(100, 170, 100);
    expect(first).toMatchObject({ kind: "wheel", dy: 30 });
    expect(gesture.move(100, 160, 100 + SCROLL_INTERVAL_MS - 1)).toBeNull();
    expect(gesture.move(100, 150, 100 + SCROLL_INTERVAL_MS)).toMatchObject({ kind: "wheel", dy: 20 });
    // Lifting flushes what is left; scrolling never taps.
    expect(gesture.end(100, 145, 300)).toMatchObject({ kind: "wheel", dy: 5 });
  });

  test("a 550 ms press is a right click, once", () => {
    const gesture = new TouchGesture();
    gesture.begin(40, 40, 0);
    expect(gesture.poll(LONG_PRESS_MS - 1)).toBeNull();
    expect(gesture.poll(LONG_PRESS_MS)).toEqual({ kind: "click", x: 40, y: 40, button: "right" });
    expect(gesture.end(40, 40, LONG_PRESS_MS + 100)).toBeNull();
  });

  test("a press that moved past the slop never right clicks", () => {
    const gesture = new TouchGesture();
    gesture.begin(40, 40, 0);
    gesture.move(60, 40, 100);
    expect(gesture.poll(LONG_PRESS_MS + 10)).toBeNull();
  });

  test("a second finger cancels the gesture", () => {
    const gesture = new TouchGesture();
    gesture.begin(40, 40, 0);
    gesture.cancel();
    expect(gesture.end(40, 40, 50)).toBeNull();
  });
});
