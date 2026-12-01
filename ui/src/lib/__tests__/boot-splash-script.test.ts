import { describe, expect, test } from "bun:test";

// The splash must paint before the app bundle loads, so it is an inline script in index.html.
// These tests run that exact script against a fake phone, browser tab or installed app.
const html = await Bun.file(new URL("../../../index.html", import.meta.url)).text();
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";

const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36";
const MAC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";

interface Launch {
  userAgent?: string;
  /** iOS Home Screen app flag. */
  iosStandalone?: boolean;
  /** `(display-mode: standalone)`: an installed app on iOS or Android. */
  displayStandalone?: boolean;
  navigationType?: string;
  session?: Record<string, string>;
  local?: Record<string, string>;
  shell?: boolean;
  now?: number;
}

function storage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    values,
  };
}

function launch(options: Launch = {}) {
  const appended: unknown[] = [];
  const listeners: Record<string, () => void> = {};
  const local = storage(options.local);
  const session = storage(options.session);
  const window = {
    matchMedia: (query: string) => ({
      matches: query === "(pointer: coarse)" || (query === "(display-mode: standalone)" && !!options.displayStandalone),
    }),
    addEventListener: (type: string, listener: () => void) => {
      listeners[type] = listener;
    },
    __AWESOMIC_SHELL__: options.shell ? { version: 1 } : undefined,
  };
  const element = { setAttribute() {}, addEventListener() {}, remove() {} };
  const document = {
    createElement: () => element,
    body: { appendChild: (node: unknown) => appended.push(node) },
  };
  const navigator = { userAgent: options.userAgent ?? IPHONE_UA, standalone: options.iosStandalone };
  const performance = { getEntriesByType: () => [{ type: options.navigationType ?? "navigate" }] };
  const now = options.now ?? 1_000_000;
  const DateStub = { now: () => now };
  new Function(
    "window",
    "document",
    "navigator",
    "screen",
    "performance",
    "sessionStorage",
    "localStorage",
    "setTimeout",
    "Date",
    script,
  )(window, document, navigator, { width: 390, height: 844 }, performance, session, local, () => 0, DateStub);
  return { shown: appended.length === 1, local: local.values, listeners };
}

describe("boot splash in the mobile browser", () => {
  test("plays on the first open of a tab, then not on a reload or a second page load", () => {
    expect(launch().shown).toBe(true);
    expect(launch({ navigationType: "reload" }).shown).toBe(false);
    expect(launch({ session: { "aw-boot-splash": "1" } }).shown).toBe(false);
  });

  test("never plays on desktop or in the native apps, which have their own launch screen", () => {
    expect(launch({ userAgent: MAC_UA }).shown).toBe(false);
    expect(launch({ shell: true }).shown).toBe(false);
    expect(launch({ shell: true, iosStandalone: true }).shown).toBe(false);
  });
});

describe("boot splash in an installed app", () => {
  test("plays on every launch of the iOS Home Screen app, even with a session left from before", () => {
    expect(launch({ iosStandalone: true, session: { "aw-boot-splash": "1" } }).shown).toBe(true);
    expect(launch({ iosStandalone: true, navigationType: "reload" }).shown).toBe(true);
  });

  test("plays on an Android install launch", () => {
    expect(launch({ userAgent: ANDROID_UA, displayStandalone: true }).shown).toBe(true);
    expect(launch({ userAgent: ANDROID_UA, displayStandalone: true, local: { "aw-app-left": "1" } }).shown).toBe(true);
  });

  test("skips a page the app loaded itself a moment after leaving the last one", () => {
    const now = 1_000_000;
    expect(launch({ displayStandalone: true, now, local: { "aw-app-left": String(now - 1_000) } }).shown).toBe(false);
    expect(launch({ displayStandalone: true, now, local: { "aw-app-left": String(now - 60_000) } }).shown).toBe(true);
  });

  test("records when a page of the app is left", () => {
    const app = launch({ displayStandalone: true, now: 42 });
    app.listeners.pagehide?.();
    expect(app.local.get("aw-app-left")).toBe("42");
  });
});
