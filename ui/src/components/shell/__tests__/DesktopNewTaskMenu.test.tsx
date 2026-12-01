/**
 * The desktop menu's New Task must work from every signed-in page, including the
 * full-window pages that render outside the studio shell (settings, admin, profiles).
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();

const { useAuthStore } = await import("../../../stores/auth-store");
const { DESKTOP_NEW_TASK_EVENT } = await import("../../../hooks/use-desktop-new-task-event");
const { DesktopNewTaskMenu } = await import("../DesktopNewTaskMenu");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The plan read asks the worker for its admission policy; leave it pending so nothing else runs.
const originalFetch = globalThis.fetch;
globalThis.fetch = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;

let root: Root | null = null;
let subscriptions: string[];
let fire: (() => void) | null;
let currentPath: string;

function LocationProbe() {
  currentPath = useLocation().pathname;
  return null;
}

async function render(path: string, desktop: boolean): Promise<void> {
  subscriptions = [];
  fire = null;
  currentPath = "";
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  if (desktop) {
    Object.assign(window, {
      todesktop: {
        objectStore: async ({ payload }: { payload: { event: string; onMessage: (event: string) => void } }) => {
          subscriptions.push(payload.event);
          fire = () => payload.onMessage(payload.event);
          return () => undefined;
        },
        invoke: async () => undefined,
      },
    });
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
  });
  root = createRoot(window.document.getElementById("root") as unknown as HTMLElement);
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={[path]}>
        <DesktopNewTaskMenu />
        <LocationProbe />
      </MemoryRouter>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function signIn() {
  useAuthStore.setState({
    user: { id: "u1", email: "user@example.test", name: "User", role: "user", teamId: "team-1" } as never,
    token: "token",
    isLoading: false,
  });
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  // linkedom's window forwards unknown writes to globalThis; never leak the fake bridge.
  delete (globalThis as { todesktop?: unknown }).todesktop;
  useAuthStore.setState({ user: null, token: null, isLoading: false });
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("DesktopNewTaskMenu", () => {
  test("New Task from the desktop menu opens New task from Settings, outside the studio shell", async () => {
    signIn();
    await render("/settings/account", true);
    expect(subscriptions).toEqual([DESKTOP_NEW_TASK_EVENT]);

    await act(async () => fire?.());

    expect(currentPath).toBe("/recents");
  });

  test("does not listen while signed out", async () => {
    await render("/u/someone", true);
    expect(subscriptions).toEqual([]);
  });

  test("does not listen in a plain browser", async () => {
    signIn();
    await render("/settings/account", false);
    expect(subscriptions).toEqual([]);
  });
});
