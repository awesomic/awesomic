import { describe, expect, test } from "bun:test";
import { BROWSER_MODIFIER } from "@/shared/browser-contract.ts";
import {
  inputCommands,
  isControlInput,
  isDeniedAccelerator,
  PointerMoveCoalescer,
  parseKeyCombo,
  parseViewerMessage,
  virtualKeyCode,
} from "../input.ts";

const { ctrl, meta, shift } = BROWSER_MODIFIER;

describe("PointerMoveCoalescer", () => {
  const move = (x: number) => ({ method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x } });
  const press = { method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 0 } };

  test("moves sent while one is in flight collapse to the latest; a failed send still releases the next", async () => {
    const sent: unknown[] = [];
    const replies: Array<(ok: boolean) => void> = [];
    const coalescer = new PointerMoveCoalescer((command) => {
      sent.push(command.params.x);
      return new Promise((resolve, reject) => replies.push((ok) => (ok ? resolve(null) : reject(new Error("x")))));
    });
    for (let x = 1; x <= 10; x += 1) coalescer.dispatch(move(x));
    expect(sent).toEqual([1]);
    replies.shift()?.(false);
    await Bun.sleep(0);
    expect(sent).toEqual([1, 10]);
    coalescer.dispatch(move(11));
    coalescer.dispatch(press);
    expect(sent).toEqual([1, 10, 11, 0]);
  });
});

describe("accelerator denylist", () => {
  test("DevTools, new windows/tabs and browser pages are denied", () => {
    expect(isDeniedAccelerator("F12", "F12", 0)).toBe(true);
    for (const letter of ["I", "J", "C"]) expect(isDeniedAccelerator(letter, `Key${letter}`, ctrl | shift)).toBe(true);
    for (const letter of ["n", "t", "w"]) {
      expect(isDeniedAccelerator(letter, `Key${letter.toUpperCase()}`, ctrl)).toBe(true);
      expect(isDeniedAccelerator(letter, `Key${letter.toUpperCase()}`, meta)).toBe(true);
    }
    expect(isDeniedAccelerator("N", "KeyN", meta | shift)).toBe(true);
  });

  test("clear browsing data, bookmarks, quit, save and print are denied", () => {
    for (const mod of [ctrl, meta]) {
      expect(isDeniedAccelerator("Delete", "Delete", mod | shift)).toBe(true);
      expect(isDeniedAccelerator("O", "KeyO", mod | shift)).toBe(true);
      expect(isDeniedAccelerator("Q", "KeyQ", mod | shift)).toBe(true);
      expect(isDeniedAccelerator("s", "KeyS", mod)).toBe(true);
      expect(isDeniedAccelerator("p", "KeyP", mod)).toBe(true);
    }
    // Deleting a word and plain Delete still reach the page.
    expect(isDeniedAccelerator("Delete", "Delete", ctrl)).toBe(false);
    expect(isDeniedAccelerator("Delete", "Delete", shift)).toBe(false);
    expect(isDeniedAccelerator("q", "KeyQ", ctrl)).toBe(false);
  });

  test("ordinary editing shortcuts and typing pass", () => {
    expect(isDeniedAccelerator("a", "KeyA", ctrl)).toBe(false);
    expect(isDeniedAccelerator("c", "KeyC", ctrl)).toBe(false);
    expect(isDeniedAccelerator("v", "KeyV", meta)).toBe(false);
    expect(isDeniedAccelerator("t", "KeyT", 0)).toBe(false);
    expect(isDeniedAccelerator("I", "KeyI", shift)).toBe(false);
  });
});

describe("viewer input → CDP", () => {
  test("mouse down maps to mousePressed with button bits", () => {
    expect(
      inputCommands({ type: "mouse", event: "down", x: 10, y: 20, button: "left", clicks: 1, modifiers: 0 }),
    ).toEqual([
      {
        method: "Input.dispatchMouseEvent",
        params: { type: "mousePressed", x: 10, y: 20, button: "left", buttons: 1, clickCount: 1, modifiers: 0 },
      },
    ]);
  });

  test("wheel maps to mouseWheel", () => {
    expect(inputCommands({ type: "wheel", x: 1, y: 2, dx: 0, dy: 120, modifiers: 0 })?.[0]?.params).toMatchObject({
      type: "mouseWheel",
      deltaY: 120,
    });
  });

  test("Enter carries its virtual key code and text; shortcuts carry no text", () => {
    expect(
      inputCommands({ type: "key", event: "down", key: "Enter", code: "Enter", modifiers: 0 })?.[0]?.params,
    ).toMatchObject({
      type: "keyDown",
      windowsVirtualKeyCode: 13,
      text: "\r",
    });
    expect(
      inputCommands({ type: "key", event: "down", key: "a", code: "KeyA", modifiers: ctrl })?.[0]?.params,
    ).toMatchObject({
      type: "rawKeyDown",
      windowsVirtualKeyCode: 65,
    });
    expect(
      inputCommands({ type: "key", event: "down", key: "a", code: "KeyA", modifiers: ctrl })?.[0]?.params.text,
    ).toBeUndefined();
  });

  test("denied accelerators produce no commands", () => {
    expect(inputCommands({ type: "key", event: "down", key: "F12", code: "F12", modifiers: 0 })).toEqual([]);
    expect(inputCommands({ type: "key", event: "down", key: "t", code: "KeyT", modifiers: meta })).toEqual([]);
  });

  test("text, IME and touch", () => {
    expect(inputCommands({ type: "text", text: "héllo" })).toEqual([
      { method: "Input.insertText", params: { text: "héllo" } },
    ]);
    expect(inputCommands({ type: "ime", text: "にほ", selection_start: 2, selection_end: 2 })?.[0]?.method).toBe(
      "Input.imeSetComposition",
    );
    expect(inputCommands({ type: "touch", event: "start", points: [{ x: 5, y: 6, id: 1 }] })).toEqual([
      { method: "Input.dispatchTouchEvent", params: { type: "touchStart", touchPoints: [{ x: 5, y: 6, id: 1 }] } },
    ]);
    expect(
      inputCommands({ type: "touch", event: "end", points: [{ x: 5, y: 6, id: 1 }] })?.[0]?.params.touchPoints,
    ).toEqual([]);
  });

  test("control messages are not page input", () => {
    expect(inputCommands({ type: "visible", value: false })).toBeNull();
    expect(inputCommands({ type: "give_back" })).toBeNull();
  });

  test("hovering does not take control; clicks and keys do", () => {
    expect(isControlInput({ type: "mouse", event: "move", x: 0, y: 0, button: "none", clicks: 0, modifiers: 0 })).toBe(
      false,
    );
    expect(isControlInput({ type: "mouse", event: "down", x: 0, y: 0, button: "left", clicks: 1, modifiers: 0 })).toBe(
      true,
    );
    expect(isControlInput({ type: "text", text: "a" })).toBe(true);
    expect(isControlInput({ type: "take_over" })).toBe(true);
    expect(isControlInput({ type: "give_back" })).toBe(false);
    expect(isControlInput({ type: "file_chooser_answer", files: [] })).toBe(false);
    expect(isControlInput({ type: "viewport", width: 1, height: 1, dpr: 1, kind: "desktop" })).toBe(false);
  });

  test("key combos and virtual key codes", () => {
    expect(parseKeyCombo("Shift+Tab")).toEqual({ key: "Tab", code: "Tab", modifiers: shift });
    expect(parseKeyCombo("ArrowDown")).toEqual({ key: "ArrowDown", code: "ArrowDown", modifiers: 0 });
    expect(parseKeyCombo("Control+")).toBeNull();
    expect(virtualKeyCode("Backspace", "Backspace")).toBe(8);
    expect(virtualKeyCode("5", "Digit5")).toBe(53);
    expect(virtualKeyCode("F5", "F5")).toBe(116);
    expect(virtualKeyCode(",", "Comma")).toBe(188);
  });
});

describe("viewer message parsing", () => {
  test("well-formed messages parse", () => {
    expect(parseViewerMessage('{"type":"visible","value":false}')).toEqual({ type: "visible", value: false });
    expect(parseViewerMessage('{"type":"slow","behind_ms":900}')).toEqual({ type: "slow", behind_ms: 900 });
    expect(parseViewerMessage('{"type":"take_over"}')).toEqual({ type: "take_over" });
  });

  test("only a file chooser answer may be larger than an input message", () => {
    const data = "A".repeat(100_000);
    expect(
      parseViewerMessage(
        JSON.stringify({
          type: "file_chooser_answer",
          files: [{ name: "a.png", mime: "image/png", data_base64: data }],
        }),
      ),
    ).toEqual({ type: "file_chooser_answer", files: [{ name: "a.png", mime: "image/png", data_base64: data }] });
    expect(parseViewerMessage(JSON.stringify({ type: "text", text: "a".repeat(20_000) }))).toBeNull();
    expect(parseViewerMessage('{"type":"file_chooser_answer","files":[{"name":"a"}]}')).toBeNull();
  });

  test("malformed or unknown messages are null", () => {
    for (const raw of [
      "not json",
      "[]",
      '{"type":"eval","code":"1"}',
      '{"type":"mouse","event":"constructor","x":1,"y":1,"button":"left"}',
      '{"type":"mouse","event":"down","x":"1","y":1,"button":"left"}',
      '{"type":"key","event":"down","key":"a"}',
      '{"type":"touch","event":"start","points":[{"x":1}]}',
      '{"type":"history","action":"close"}',
    ]) {
      expect(parseViewerMessage(raw)).toBeNull();
    }
  });
});
