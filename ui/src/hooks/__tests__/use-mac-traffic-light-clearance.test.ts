/**
 * Behaviour of the macOS traffic-light clearance predicate and its CSS-variable
 * helper.
 *
 * The hook decides whether the OS is painting its window buttons over the
 * top-left of our web content, so every surface that draws chrome up there — the
 * shell header and every full-window overlay that covers it — reserves the same
 * room from one source of truth. Getting the predicate wrong is visible either
 * way: too narrow and the traffic lights land on a real control, too wide and a
 * Windows build or an iPad grows 110px of unexplained empty title bar.
 *
 * Both hooks read their inputs from the ambient window/navigator, so these cases
 * mount them for real against a linkedom document (the repo's DOM idiom — there
 * is no @testing-library here) and drive a fake ToDesktop bridge that speaks the
 * same events as the one in `src/lib/__tests__/desktop-shell.test.ts`.
 */

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { CSSProperties } from "react";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MAC_TRAFFIC_LIGHT_CLEARANCE_PX } from "../../lib/desktop-shell";
import {
  MAC_TRAFFIC_LIGHT_CLEARANCE_VAR,
  useMacTrafficLightClearance,
  useMacTrafficLightClearanceVars,
} from "../use-mac-traffic-light-clearance";

const ENTER_FULLSCREEN_EVENT = "window.enter-full-screen";
const LEAVE_FULLSCREEN_EVENT = "window.leave-full-screen";

interface FakeToDesktopBridge {
  /** The object we hang on `window.todesktop`, shaped like ToDesktop Builder's preload. */
  readonly todesktop: unknown;
  /** Fires the bridge event the native window emits when the user toggles fullscreen. */
  emit(event: string): void;
  /** Answers a `isFullscreen()` call that was deliberately left pending. */
  settleFullscreenQuery(fullscreen: boolean): void;
  /** Live listener registrations, so unmount cleanup is observable. */
  listenerCount(): number;
}

/**
 * ToDesktop's preload exposes `todesktop.window.isFullscreen()` plus `on`/`off`
 * for the two fullscreen events. Registrations are kept as a list, not a map:
 * the harness mounts both hooks, so the same event name is subscribed twice and
 * a map would silently drop one of them.
 */
function createToDesktopBridge(options: { fullscreen?: boolean | "pending" } = {}): FakeToDesktopBridge {
  const registrations: Array<{ event: string; listener: () => void }> = [];
  let settle: ((fullscreen: boolean) => void) | null = null;
  const answer =
    options.fullscreen === "pending"
      ? new Promise<boolean>((resolve) => {
          settle = resolve;
        })
      : Promise.resolve(options.fullscreen === true);

  return {
    todesktop: {
      window: { isFullscreen: () => answer },
      on(event: string, listener: () => void) {
        registrations.push({ event, listener });
      },
      off(event: string, listener: () => void) {
        const index = registrations.findIndex((entry) => entry.event === event && entry.listener === listener);
        if (index !== -1) registrations.splice(index, 1);
      },
    },
    emit(event) {
      for (const entry of [...registrations]) if (entry.event === event) entry.listener();
    },
    settleFullscreenQuery(fullscreen) {
      settle?.(fullscreen);
    },
    listenerCount() {
      return registrations.length;
    },
  };
}

const originalGlobals = {
  window: (globalThis as { window?: unknown }).window,
  document: (globalThis as { document?: unknown }).document,
  navigator: (globalThis as { navigator?: unknown }).navigator,
};

let root: Root | null = null;
let rendered: { clearance: boolean; vars: CSSProperties | undefined } = { clearance: false, vars: undefined };

function Harness(): null {
  rendered = { clearance: useMacTrafficLightClearance(), vars: useMacTrafficLightClearanceVars() };
  return null;
}

interface ShellOptions {
  /** `navigator.platform`, the only platform signal `isMacDesktopApp` reads. */
  platform: string;
  /** Present only inside the ToDesktop desktop app. */
  todesktop?: unknown;
  /** Present only inside the iOS Capacitor shell. */
  awesomicShell?: unknown;
}

/**
 * Every linkedom window proxies one shared target, so a shell global set for one
 * case is visible to every later window — including other test files in the same
 * `bun test` process. Assign and remove them explicitly rather than assuming a
 * fresh document starts clean.
 */
function setShellGlobal(window: object, key: string, value: unknown): void {
  const slot = window as unknown as Record<string, unknown>;
  if (value === undefined) delete slot[key];
  else slot[key] = value;
}

/** Installs a fresh document plus the ambient globals both hooks read at render time. */
function installShell({ platform, todesktop, awesomicShell }: ShellOptions): void {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  setShellGlobal(window, "todesktop", todesktop);
  setShellGlobal(window, "__AWESOMIC_SHELL__", awesomicShell);
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { platform, userAgent: window.navigator?.userAgent ?? "test" },
  });
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
}

async function mountHarness(): Promise<void> {
  const container = (globalThis as unknown as { document: Document }).document.getElementById("root");
  if (!container) throw new Error("missing root container");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root?.render(createElement(Harness));
    await Promise.resolve();
  });
  // The bridge answers `isFullscreen()` asynchronously; let that reply land.
  await act(async () => {
    await Promise.resolve();
  });
}

/** Mounts the hooks in the given shell and returns what they produced. */
async function renderIn(options: ShellOptions): Promise<{ clearance: boolean; vars: CSSProperties | undefined }> {
  installShell(options);
  await mountHarness();
  return rendered;
}

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
});

afterAll(() => {
  const installed = (globalThis as { window?: object }).window;
  if (installed) {
    setShellGlobal(installed, "todesktop", undefined);
    setShellGlobal(installed, "__AWESOMIC_SHELL__", undefined);
  }
  Object.assign(globalThis, { window: originalGlobals.window, document: originalGlobals.document });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalGlobals.navigator });
});

describe("useMacTrafficLightClearance", () => {
  test("the plain browser reserves nothing, even on a Mac", async () => {
    // Safari/Chrome on macOS: the traffic lights belong to the browser window,
    // not to our content, so there is nothing to clear.
    const { clearance, vars } = await renderIn({ platform: "MacIntel" });

    expect(clearance).toBe(false);
    expect(vars).toBeUndefined();
  });

  test("a ToDesktop window on macOS reserves the clearance and publishes it to its subtree", async () => {
    const bridge = createToDesktopBridge({ fullscreen: false });

    const { clearance, vars } = await renderIn({ platform: "MacIntel", todesktop: bridge.todesktop });

    expect(clearance).toBe(true);
    // Value and key both come from the single owners, so changing the number in
    // `desktop-shell.ts` can never leave this expectation quietly stale.
    expect(vars).toEqual({ [MAC_TRAFFIC_LIGHT_CLEARANCE_VAR]: `${MAC_TRAFFIC_LIGHT_CLEARANCE_PX}px` } as CSSProperties);
    expect(Object.keys(vars ?? {})).toEqual([MAC_TRAFFIC_LIGHT_CLEARANCE_VAR]);
  });

  test("Windows and Linux desktop builds reserve nothing — their buttons are outside the web content", async () => {
    const windows = await renderIn({
      platform: "Win32",
      todesktop: createToDesktopBridge({ fullscreen: false }).todesktop,
    });
    expect(windows).toEqual({ clearance: false, vars: undefined });

    if (root) await act(async () => root?.unmount());
    root = null;

    const linux = await renderIn({
      platform: "Linux x86_64",
      todesktop: createToDesktopBridge({ fullscreen: false }).todesktop,
    });
    expect(linux).toEqual({ clearance: false, vars: undefined });
  });

  test("an iPad never reserves it, despite reporting navigator.platform === 'MacIntel'", async () => {
    // The iPad trap: iPadOS reports the desktop-Safari platform string, so a
    // platform-only check would grow a 110px gutter on every iPad. The mobile
    // product is the iOS Capacitor shell, which injects `__AWESOMIC_SHELL__`
    // and never ToDesktop's `todesktop` global — so requiring `todesktop`, as
    // `isMacDesktopApp` does, is what keeps iPads out. This case fails the
    // moment someone "simplifies" the predicate to a platform sniff.
    const { clearance, vars } = await renderIn({
      platform: "MacIntel",
      awesomicShell: { platform: "ios", version: 1 },
    });

    expect(clearance).toBe(false);
    expect(vars).toBeUndefined();
  });

  test("native fullscreen reserves nothing — macOS hides the traffic lights there", async () => {
    const bridge = createToDesktopBridge({ fullscreen: true });

    const { clearance, vars } = await renderIn({ platform: "MacIntel", todesktop: bridge.todesktop });

    expect(clearance).toBe(false);
    expect(vars).toBeUndefined();
  });

  test("follows the bridge's enter/leave events while the window stays open", async () => {
    const bridge = createToDesktopBridge({ fullscreen: false });
    await renderIn({ platform: "MacIntel", todesktop: bridge.todesktop });
    expect(rendered.clearance).toBe(true);

    await act(async () => {
      bridge.emit(ENTER_FULLSCREEN_EVENT);
    });
    expect(rendered.clearance).toBe(false);
    expect(rendered.vars).toBeUndefined();

    await act(async () => {
      bridge.emit(LEAVE_FULLSCREEN_EVENT);
    });
    expect(rendered.clearance).toBe(true);
    expect(rendered.vars).toEqual({
      [MAC_TRAFFIC_LIGHT_CLEARANCE_VAR]: `${MAC_TRAFFIC_LIGHT_CLEARANCE_PX}px`,
    } as CSSProperties);
  });

  test("an event that arrives first beats the late answer to the startup query", async () => {
    // Mounting asks `isFullscreen()` and subscribes at the same time. If the
    // user is already toggling, the event describes a newer state than the
    // pending reply — the reply must not overwrite it.
    const bridge = createToDesktopBridge({ fullscreen: "pending" });
    await renderIn({ platform: "MacIntel", todesktop: bridge.todesktop });

    await act(async () => {
      bridge.emit(ENTER_FULLSCREEN_EVENT);
    });
    expect(rendered.clearance).toBe(false);

    await act(async () => {
      bridge.settleFullscreenQuery(false);
      await Promise.resolve();
    });
    expect(rendered.clearance).toBe(false);
  });

  test("releases its bridge listeners on unmount, so a closed overlay stops listening", async () => {
    const bridge = createToDesktopBridge({ fullscreen: false });
    await renderIn({ platform: "MacIntel", todesktop: bridge.todesktop });
    expect(bridge.listenerCount()).toBeGreaterThan(0);

    await act(async () => root?.unmount());
    root = null;

    expect(bridge.listenerCount()).toBe(0);
  });
});

describe("clearance constants", () => {
  test("the clearance is owned once: 110px under the agreed custom-property name", () => {
    expect(MAC_TRAFFIC_LIGHT_CLEARANCE_PX).toBe(110);
    expect(MAC_TRAFFIC_LIGHT_CLEARANCE_VAR).toBe("--mac-traffic-light-clearance");
  });
});
