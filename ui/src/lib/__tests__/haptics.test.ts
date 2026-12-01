import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import {
  HAPTIC_KINDS,
  hapticForTarget,
  hapticForToast,
  isHapticKind,
  PHONE_UA,
  VIBRATION_PATTERNS,
} from "@/lib/haptics";

function el(html: string, selector: string): Element {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  return document.querySelector(selector) as unknown as Element;
}

describe("haptics", () => {
  test("every kind has an Android pattern", () => {
    for (const kind of HAPTIC_KINDS) {
      expect(VIBRATION_PATTERNS[kind]).toBeDefined();
    }
    expect(isHapticKind("medium")).toBe(true);
    expect(isHapticKind("none")).toBe(false);
  });

  test("maps taps to the right kind and keeps plain links silent", () => {
    expect(hapticForTarget(el('<button aria-label="Send prompt"><span>Send</span></button>', "span"))).toBe("medium");
    expect(hapticForTarget(el('<button role="switch"></button>', "button"))).toBe("selection");
    expect(hapticForTarget(el('<button data-haptic="success"><i></i></button>', "i"))).toBe("success");
    expect(hapticForTarget(el('<button role="tab" data-haptic="none"></button>', "button"))).toBeNull();
    expect(hapticForTarget(el('<button type="submit" disabled></button>', "button"))).toBeNull();
    expect(hapticForTarget(el('<a href="/x">x</a>', "a"))).toBeNull();
    expect(hapticForTarget(el('<button aria-label="Copy link"></button>', "button"))).toBe("success");
    expect(hapticForTarget(el('<button aria-label="Stop and transcribe"></button>', "button"))).toBe("medium");
    expect(hapticForTarget(el('<button data-variant="destructive">Delete</button>', "button"))).toBe("warning");
    expect(hapticForTarget(el('<button aria-haspopup="menu">More</button>', "button"))).toBe("light");
    expect(hapticForTarget(el('<div role="menuitem">Rename</div>', "div"))).toBe("selection");
  });

  test("only outcome toasts buzz", () => {
    expect(hapticForToast("success")).toBe("success");
    expect(hapticForToast("error")).toBe("error");
    expect(hapticForToast("info")).toBeNull();
    expect(hapticForToast(null)).toBeNull();
  });

  test("only phone operating systems qualify, never desktop or tablets", () => {
    const phones = [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Mobile Safari/537.36",
    ];
    const others = [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36 Edg/128.0",
      "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36",
      "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    ];
    for (const ua of phones) expect(PHONE_UA.test(ua)).toBe(true);
    for (const ua of others) expect(PHONE_UA.test(ua)).toBe(false);
  });
});
