import { describe, expect, it, mock } from "bun:test";
import { dispatchKey } from "../use-keyboard-shortcuts";

describe("dispatchKey", () => {
  const makeEvent = (key: string) => ({ key }) as KeyboardEvent;

  it("invokes the handler whose key matches", () => {
    const onEscape = mock(() => {});
    const onEnter = mock(() => {});
    const hit = dispatchKey(makeEvent("Escape"), { Escape: onEscape, Enter: onEnter });
    expect(hit).toBe(true);
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(onEnter).toHaveBeenCalledTimes(0);
  });

  it("returns false when no key matches", () => {
    const handler = mock(() => {});
    const hit = dispatchKey(makeEvent("Tab"), { Escape: handler });
    expect(hit).toBe(false);
    expect(handler).toHaveBeenCalledTimes(0);
  });

  it("is case-sensitive (a vs A)", () => {
    const lower = mock(() => {});
    const upper = mock(() => {});
    dispatchKey(makeEvent("a"), { a: lower, A: upper });
    expect(lower).toHaveBeenCalledTimes(1);
    expect(upper).toHaveBeenCalledTimes(0);
  });
});
