import { describe, expect, test } from "bun:test";
import {
  bringDesktopWindowForward,
  isDesktopApp,
  isMacDesktopApp,
  openUrlInDesktopSystemBrowser,
  readDesktopFullscreen,
  subscribeDesktopBuilderEvent,
  subscribeDesktopFullscreen,
  writeDesktopClipboardText,
} from "../desktop-shell";

describe("isDesktopApp", () => {
  test("false when there is no window at all", () => {
    expect(isDesktopApp(undefined)).toBe(false);
  });

  test("false in a plain browser window", () => {
    expect(isDesktopApp({})).toBe(false);
  });

  test("true when ToDesktop injected its global", () => {
    expect(isDesktopApp({ todesktop: {} })).toBe(true);
  });
});

describe("isMacDesktopApp", () => {
  test("true only for a ToDesktop window on macOS", () => {
    expect(isMacDesktopApp({ todesktop: {} }, "MacIntel")).toBe(true);
  });

  test("false for the browser and non-macOS desktop wrappers", () => {
    expect(isMacDesktopApp({}, "MacIntel")).toBe(false);
    expect(isMacDesktopApp({ todesktop: {} }, "Win32")).toBe(false);
    expect(isMacDesktopApp({ todesktop: {} }, "Linux x86_64")).toBe(false);
  });
});

describe("desktop fullscreen bridge", () => {
  test("reads the current state from ToDesktop's injected window API", async () => {
    const win = {
      todesktop: {
        window: {
          isFullscreen: async () => true,
        },
      },
    };

    expect(await readDesktopFullscreen(win)).toBe(true);
    expect(await readDesktopFullscreen({})).toBe(false);
  });

  test("subscribes to the verified legacy fullscreen events and removes the exact listeners", () => {
    const listeners = new Map<string, () => void>();
    const registrations: Array<{ event: string; eventId: string }> = [];
    const removals: Array<{ event: string; eventId: string }> = [];
    const changes: boolean[] = [];
    const win = {
      todesktop: {
        on(event: string, listener: () => void, eventId: string) {
          registrations.push({ event, eventId });
          listeners.set(event, listener);
        },
        off(event: string, _listener: () => void, eventId: string) {
          removals.push({ event, eventId });
        },
      },
    };

    const unsubscribe = subscribeDesktopFullscreen((fullscreen) => changes.push(fullscreen), win);

    expect(registrations.map(({ event }) => event)).toEqual(["window.enter-full-screen", "window.leave-full-screen"]);
    expect(registrations[0]?.eventId).not.toBe(registrations[1]?.eventId);

    listeners.get("window.enter-full-screen")?.();
    listeners.get("window.leave-full-screen")?.();
    expect(changes).toEqual([true, false]);

    unsubscribe();
    expect(removals).toEqual(registrations);
  });

  test("falls back safely when the wrapper has no fullscreen event bridge", () => {
    const changes: boolean[] = [];
    const unsubscribe = subscribeDesktopFullscreen((fullscreen) => changes.push(fullscreen), {
      todesktop: {},
    });

    unsubscribe();
    expect(changes).toEqual([]);
  });
});

describe("desktop system-browser bridge", () => {
  test("opens through ToDesktop contents and reports when the bridge is unavailable", async () => {
    const opened: string[] = [];
    const operation = openUrlInDesktopSystemBrowser("https://auth.openai.com/device", {
      todesktop: {
        contents: {
          openUrlInBrowser: async (url: string) => {
            opened.push(url);
          },
        },
      },
    });

    expect(operation).not.toBeNull();
    await operation;
    expect(opened).toEqual(["https://auth.openai.com/device"]);
    expect(openUrlInDesktopSystemBrowser("https://auth.openai.com/device", {})).toBeNull();
  });

  test("preserves asynchronous and synchronous bridge failures as rejected operations", async () => {
    const asynchronous = openUrlInDesktopSystemBrowser("https://auth.openai.com/device", {
      todesktop: {
        contents: {
          openUrlInBrowser: async () => {
            throw new Error("native rejection");
          },
        },
      },
    });
    const synchronous = openUrlInDesktopSystemBrowser("https://auth.openai.com/device", {
      todesktop: {
        contents: {
          openUrlInBrowser: () => {
            throw new Error("native throw");
          },
        },
      },
    });

    expect(asynchronous).not.toBeNull();
    expect(synchronous).not.toBeNull();
    await expect(synchronous).rejects.toThrow("native throw");
    await expect(asynchronous).rejects.toThrow("native rejection");
  });
});

describe("desktop clipboard bridge", () => {
  test("writes through the client-core clipboard command the shell allowlists for the page", async () => {
    const commands: unknown[] = [];
    const operation = writeDesktopClipboardText("https://studio.example.test/mcp", {
      todesktop: {
        invoke: async (options: unknown) => {
          commands.push(options);
        },
      },
    });

    expect(operation).not.toBeNull();
    await operation;
    expect(commands).toEqual([
      {
        metadata: { package: { name: "client-core", version: "1.20.0" }, invoke: { version: "1.0.0" } },
        payload: {
          command: { namespace: "clipboard", method: "writeText", args: ["https://studio.example.test/mcp"] },
        },
      },
    ]);
  });

  test("is unavailable in a browser and in a shell without invoke", () => {
    expect(writeDesktopClipboardText("x", {})).toBeNull();
    expect(writeDesktopClipboardText("x", { todesktop: {} })).toBeNull();
  });

  test("preserves asynchronous and synchronous bridge failures as rejected operations", async () => {
    const asynchronous = writeDesktopClipboardText("x", {
      todesktop: {
        invoke: async () => {
          throw new Error("native rejection");
        },
      },
    });
    const synchronous = writeDesktopClipboardText("x", {
      todesktop: {
        invoke: () => {
          throw new Error("bridge threw");
        },
      },
    });

    await expect(synchronous).rejects.toThrow("bridge threw");
    await expect(asynchronous).rejects.toThrow("native rejection");
  });
});

describe("desktop Builder custom events", () => {
  test("subscribes with client-core's object.on message and unsubscribes even before it resolves", async () => {
    const messages: unknown[] = [];
    const received: string[] = [];
    let unsubscribed = 0;
    const win = {
      todesktop: {
        objectStore(message: { action: string; payload: { event: string; onMessage: (event: string) => void } }) {
          messages.push({ action: message.action, event: message.payload.event });
          message.payload.onMessage(message.payload.event);
          return Promise.resolve(() => {
            unsubscribed += 1;
          });
        },
      },
    };

    const cleanup = subscribeDesktopBuilderEvent("new-task", () => received.push("new-task"), win);
    cleanup();
    cleanup();
    await Promise.resolve();
    await Promise.resolve();

    expect(messages).toEqual([{ action: "on", event: "new-task" }]);
    expect(received).toEqual(["new-task"]);
    expect(unsubscribed).toBe(1);
  });

  test("is a no-op in a browser, on a shell without the bridge, and when the bridge throws", () => {
    expect(() => subscribeDesktopBuilderEvent("new-task", () => undefined, {})()).not.toThrow();
    expect(() => subscribeDesktopBuilderEvent("new-task", () => undefined, { todesktop: {} })()).not.toThrow();
    const originalWarn = console.warn;
    console.warn = () => undefined;
    const throwing = {
      todesktop: {
        objectStore: () => {
          throw new Error("old shell");
        },
      },
    };
    expect(() => subscribeDesktopBuilderEvent("new-task", () => undefined, throwing)()).not.toThrow();
    console.warn = originalWarn;
  });

  test("brings the window forward through show then focus, ignoring refusals", () => {
    const commands: unknown[] = [];
    bringDesktopWindowForward({
      todesktop: {
        invoke: (options: { payload: { command: unknown } }) => {
          commands.push(options.payload.command);
          throw new Error("not allowlisted");
        },
      },
    });
    bringDesktopWindowForward({});

    expect(commands).toEqual([
      { namespace: "BrowserWindow", method: "show", args: [] },
      { namespace: "BrowserWindow", method: "focus", args: [] },
    ]);
  });
});
