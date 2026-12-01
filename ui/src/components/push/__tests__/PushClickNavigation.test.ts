import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();

const { shouldReconcilePushSubscription } = await import("../../../lib/push-subscription");
const { PushClickNavigation, nativeNotificationHostSwitch, nativeNotificationTaskRoute, normalizePushTaskRoute } =
  await import("../PushClickNavigation");
const { consumeCompletedAwayPrompt, enablePushForCurrentUser, shouldShowCompletedAwayPrompt, shouldShowPushPrompt } =
  await import("../TaskPushPrompt");

describe("push click and reconciliation ownership", () => {
  test("opens another environment's notification on that environment, at its task", () => {
    const allowed = ["https://studio.example.test", "https://super.example.test"];
    const click = (additionalData: Record<string, unknown>) => ({ notification: { additionalData } });
    expect(
      nativeNotificationHostSwitch(
        click({ route: "/tasks/task-9", origin: "https://super.example.test" }),
        "https://studio.example.test",
        allowed,
      ),
    ).toEqual({ origin: "https://super.example.test", path: "/tasks/task-9" });
    // Same environment, no origin, or an origin outside the allowlist: route in this app as before.
    for (const data of [
      { route: "/tasks/task-9", origin: "https://studio.example.test" },
      { route: "/tasks/task-9" },
      { route: "/tasks/task-9", origin: "https://evil.example" },
      { route: "/tasks/task-9", origin: "https://super.example.test/path" },
      { route: "/tasks/task-9", origin: 42 },
    ]) {
      expect(nativeNotificationHostSwitch(click(data), "https://studio.example.test", allowed)).toBeNull();
    }
    // The path is still held to task routes on the target environment.
    expect(
      nativeNotificationHostSwitch(
        click({ route: "//evil.example/tasks/1", origin: "https://super.example.test" }),
        "https://studio.example.test",
        allowed,
      ),
    ).toEqual({ origin: "https://super.example.test", path: "/tasks" });
  });

  test("keeps worker click navigation inside task routes", () => {
    expect(normalizePushTaskRoute("/tasks/task-1")).toBe("/tasks/task-1");
    expect(normalizePushTaskRoute("/tasks/a%2Fb")).toBe("/tasks");
    expect(normalizePushTaskRoute("/tasks/a%5Cb")).toBe("/tasks");
    expect(normalizePushTaskRoute("/tasks/a\\b")).toBe("/tasks");
    expect(normalizePushTaskRoute("/tasks/%2E")).toBe("/tasks");
    expect(normalizePushTaskRoute("/tasks/%")).toBe("/tasks");
    expect(normalizePushTaskRoute("/tasks/task-1/")).toBe("/tasks");
    expect(normalizePushTaskRoute("/tasks/a/b")).toBe("/tasks");
    expect(normalizePushTaskRoute("/tasks//")).toBe("/tasks");
    expect(normalizePushTaskRoute("/tasks/task-1?x=1")).toBe("/tasks");
    expect(normalizePushTaskRoute("https://attacker.example/tasks/task-1")).toBe("/tasks");
    expect(normalizePushTaskRoute("https://studio.example/tasks/task-1", "https://studio.example")).toBe(
      "/tasks/task-1",
    );
    expect(normalizePushTaskRoute("https://studio.example/tasks/task-2", "https://studio.example")).toBe(
      "/tasks/task-2",
    );
    expect(normalizePushTaskRoute("https://studio.example/tasks/task-1?x=1", "https://studio.example")).toBe("/tasks");
    expect(normalizePushTaskRoute("/settings/agent")).toBe("/tasks");
  });

  test("keeps the mounted browser Web Push listener inside task routes and removes that listener on cleanup", async () => {
    const { document, window } = parseHTML("<!doctype html><div id='root'></div>");
    Object.defineProperty(window, "location", { value: { origin: "https://studio.example.test" } });
    let listener: ((event: MessageEvent<unknown>) => void) | undefined;
    let removedListener: ((event: MessageEvent<unknown>) => void) | undefined;
    const serviceWorker = {
      addEventListener: (event: string, callback: (message: MessageEvent<unknown>) => void) => {
        if (event === "message") listener = callback;
      },
      removeEventListener: (event: string, callback: (message: MessageEvent<unknown>) => void) => {
        if (event === "message") removedListener = callback;
      },
    };
    Object.assign(globalThis, {
      document,
      window,
      navigator: { serviceWorker },
      HTMLElement: window.HTMLElement,
    });
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.getElementById("root") as unknown as HTMLElement;
    const root = createRoot(container);
    const RouteProbe = () => {
      const location = useLocation();
      return React.createElement("output", null, location.pathname);
    };
    await act(async () => {
      root.render(
        React.createElement(
          MemoryRouter,
          { initialEntries: ["/recents"] },
          React.createElement(PushClickNavigation),
          React.createElement(RouteProbe),
        ),
      );
      await Promise.resolve();
    });
    expect(listener).toBeDefined();
    const dispatch = async (route: unknown) => {
      await act(async () => {
        listener?.({ data: { type: "web-push-click", route } } as MessageEvent<unknown>);
        await Promise.resolve();
      });
    };
    await dispatch("/tasks/browser-task");
    expect(container.textContent).toBe("/tasks/browser-task");
    await dispatch("https://studio.example.test/settings/agent");
    expect(container.textContent).toBe("/tasks");
    await dispatch("/tasks/browser-task?view=chat");
    expect(container.textContent).toBe("/tasks");
    await dispatch("/tasks/browser-task#latest");
    expect(container.textContent).toBe("/tasks");
    await act(async () => root.unmount());
    expect(removedListener).toBe(listener);
    for (const key of ["document", "window", "navigator", "HTMLElement"] as const) {
      Reflect.deleteProperty(globalThis, key);
    }
  });

  test("falls native task taps back to the tasks list for malformed, external, and non-task values", () => {
    expect(nativeNotificationTaskRoute({ notification: { additionalData: { route: "/tasks/task-1" } } })).toBe(
      "/tasks/task-1",
    );
    expect(nativeNotificationTaskRoute({ notification: { additionalData: { route: "/tasks" } } })).toBe("/tasks");
    expect(nativeNotificationTaskRoute(null)).toBe("/tasks");
    expect(nativeNotificationTaskRoute({ notification: { additionalData: { route: "/settings/agent" } } })).toBe(
      "/tasks",
    );
    expect(
      nativeNotificationTaskRoute({
        notification: { additionalData: { route: "https://attacker.example/tasks/task-1" } },
      }),
    ).toBe("/tasks");
    expect(nativeNotificationTaskRoute({ notification: { data: null } })).toBe("/tasks");
    expect(nativeNotificationTaskRoute({ route: "/tasks/task-1" })).toBe("/tasks");
  });

  test("mounts the native notification-action listener and navigates a task URL", async () => {
    const { document, window } = parseHTML("<!doctype html><div id='root'></div>");
    Object.assign(globalThis, { document, window, navigator: window.navigator, HTMLElement: window.HTMLElement });
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let listener: ((payload: unknown) => void) | undefined;
    Object.assign(window, {
      __AWESOMIC_SHELL__: {
        version: 1,
        plugins: [
          { name: "AwesomicShell", version: 1 },
          { name: "OneSignalCapacitor", version: 1 },
        ],
      },
      Capacitor: {
        Plugins: {
          OneSignalCapacitor: {
            setConsentRequired: async () => {},
            initialize: async () => {},
            setConsentGiven: async () => {},
            getPermission: async () => ({ permission: false }),
            canRequestPermission: async () => ({ canRequest: true }),
            requestPermission: async () => ({ permission: true }),
            getPushSubscriptionId: async () => ({ id: null }),
            getPushSubscriptionToken: async () => ({ token: null }),
            getPushSubscriptionOptedIn: async () => ({ optedIn: false }),
            optInPushSubscription: async () => {},
            optOutPushSubscription: async () => {},
            addListener: (_event: string, callback: (payload: unknown) => void) => {
              listener = callback;
              return { remove() {} };
            },
          },
        },
      },
    });
    const container = document.getElementById("root") as unknown as HTMLElement;
    const root = createRoot(container);
    const RouteProbe = () => {
      const location = useLocation();
      return React.createElement("output", null, location.pathname);
    };
    await act(async () => {
      root.render(
        React.createElement(
          MemoryRouter,
          { initialEntries: ["/recents"] },
          React.createElement(PushClickNavigation),
          React.createElement(RouteProbe),
        ),
      );
      await Promise.resolve();
    });
    await act(async () => {
      listener?.({ notification: { additionalData: { route: "/tasks/task-l3" } } });
      await Promise.resolve();
    });
    expect(container.textContent).toBe("/tasks/task-l3");
    await act(async () => root.unmount());
  });

  test("only reconciles an explicitly opted-in current owner once per generation", () => {
    expect(shouldReconcilePushSubscription("user-a", "user-a", 2, 1)).toBe(true);
    expect(shouldReconcilePushSubscription("user-a", "user-a", 2, 2)).toBe(false);
    expect(shouldReconcilePushSubscription("user-b", "user-a", 3, null)).toBe(false);
    expect(shouldReconcilePushSubscription(undefined, "user-a", 3, null)).toBe(false);
  });

  test("shows immediately on a mid-run blur and after a task completes while away, but never when denied", () => {
    expect(shouldShowPushPrompt(true, "granted")).toBe(true);
    expect(shouldShowPushPrompt(true, "denied")).toBe(false);
    expect(shouldShowPushPrompt(false, "granted")).toBe(false);
    // Exact lifecycle: tab hides during a running turn, the turn settles while
    // hidden, then the tab becomes visible again.
    expect(shouldShowCompletedAwayPrompt(true, true, "granted")).toBe(false);
    expect(shouldShowCompletedAwayPrompt(true, false, "granted")).toBe(true);
    expect(shouldShowCompletedAwayPrompt(true, false, "denied")).toBe(false);
    const consumed = consumeCompletedAwayPrompt(true, false, "granted");
    expect(consumed).toEqual({ show: true, wasAwayDuringRun: false });
    // A dismiss/return consumes the old run; only a new hidden-running cycle
    // may produce another prompt.
    expect(consumeCompletedAwayPrompt(consumed.wasAwayDuringRun, false, "granted")).toEqual({
      show: false,
      wasAwayDuringRun: false,
    });
    expect(consumeCompletedAwayPrompt(true, false, "granted")).toEqual({
      show: true,
      wasAwayDuringRun: false,
    });
  });

  test("claims the authenticated owner only after the prompt subscription succeeds", async () => {
    const calls: string[] = [];
    await enablePushForCurrentUser(
      "user-a",
      true,
      async (hidePreview) => calls.push(`subscribe:${hidePreview}`),
      (userId) => calls.push(`claim:${userId}`),
    );
    expect(calls).toEqual(["subscribe:true", "claim:user-a"]);
    await expect(
      enablePushForCurrentUser(
        "user-b",
        false,
        async () => {
          throw new Error("post failed");
        },
        (userId) => calls.push(`claim:${userId}`),
      ),
    ).rejects.toThrow("post failed");
    expect(calls).toEqual(["subscribe:true", "claim:user-a"]);
  });
});
