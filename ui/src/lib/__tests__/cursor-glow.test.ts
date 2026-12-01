import { describe, expect, it } from "bun:test";
import { trackCursorGlowWithin } from "../cursor-glow";

interface FakeElement {
  disabled?: boolean;
  style: { setProperty(name: string, value: string): void };
  written: Record<string, string>;
  getBoundingClientRect(): { left: number };
  closest(selector: string): FakeElement | null;
}

function element(left: number, options: { disabled?: boolean } = {}): FakeElement {
  const written: Record<string, string> = {};
  const self: FakeElement = {
    disabled: options.disabled,
    written,
    style: {
      setProperty(name, value) {
        written[name] = value;
      },
    },
    getBoundingClientRect: () => ({ left }),
    closest: () => self,
  };
  return self;
}

function pointerEvent(target: FakeElement, clientX: number) {
  return { currentTarget: target, target, clientX, pointerType: "mouse" } as never;
}

describe("cursor glow", () => {
  it("lights the enabled control under the pointer, not the group or a disabled control", () => {
    const button = element(40);
    const group = element(0);
    group.closest = () => null;
    const event = { currentTarget: group, target: button, clientX: 55, pointerType: "mouse" } as never;

    trackCursorGlowWithin(event, "button");

    expect(button.written["--glow-x"]).toBe("15px");
    expect(group.written["--glow-x"]).toBeUndefined();

    const disabled = element(0, { disabled: true });
    trackCursorGlowWithin(pointerEvent(disabled, 20), "button");
    expect(disabled.written["--glow-x"]).toBeUndefined();
  });
});
