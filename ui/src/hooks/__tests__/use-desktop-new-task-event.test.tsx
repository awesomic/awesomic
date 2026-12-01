/**
 * The desktop app's tray menu and File > New Task fire a ToDesktop Builder custom event; the
 * hook must turn it into the same New task navigation the sidebar button runs.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { DESKTOP_NEW_TASK_EVENT, useDesktopNewTaskEvent } from "../use-desktop-new-task-event";

interface Subscription {
  event: string;
  onMessage: (event: string) => void;
  unsubscribed: boolean;
}

let root: Root;
let subscriptions: Subscription[];
let invoked: string[];
let currentPath: string;

function installDesktopBridge(): void {
  Object.assign(globalThis.window, {
    todesktop: {
      objectStore: async ({ payload }: { action: "on"; payload: { event: string; onMessage: () => void } }) => {
        const subscription = { ...payload, unsubscribed: false };
        subscriptions.push(subscription);
        return () => {
          subscription.unsubscribed = true;
        };
      },
      invoke: async (options: { payload: { command: { namespace: string; method: string } } }) => {
        invoked.push(`${options.payload.command.namespace}.${options.payload.command.method}`);
      },
    },
  });
}

function Harness() {
  const navigate = useNavigate();
  currentPath = useLocation().pathname;
  useDesktopNewTaskEvent(() => navigate("/new"));
  return null;
}

async function mount(): Promise<void> {
  root = createRoot(globalThis.document.getElementById("root") as HTMLElement);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={["/board"]}>
        <Harness />
      </MemoryRouter>,
    ),
  );
}

beforeEach(() => {
  subscriptions = [];
  invoked = [];
  currentPath = "";
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as typeof HTMLElement;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const originalGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
};

afterEach(async () => {
  await act(async () => root.unmount());
  // Later tests read `globalThis.window` to detect the desktop shell; never leak the fake one.
  // linkedom's window forwards unknown writes to globalThis, so the bridge is removed there too.
  delete (globalThis as { todesktop?: unknown }).todesktop;
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  Object.assign(globalThis, originalGlobals);
});

describe("useDesktopNewTaskEvent", () => {
  test("the desktop menu's new-task event brings the window forward and opens New task", async () => {
    installDesktopBridge();
    await mount();
    expect(subscriptions.map((s) => s.event)).toEqual([DESKTOP_NEW_TASK_EVENT]);
    expect(currentPath).toBe("/board");

    await act(async () => subscriptions[0]?.onMessage(DESKTOP_NEW_TASK_EVENT));

    expect(currentPath).toBe("/new");
    expect(invoked).toEqual(["BrowserWindow.show", "BrowserWindow.focus"]);
  });

  test("does not subscribe in a plain browser", async () => {
    await mount();
    expect(subscriptions).toEqual([]);
    expect(currentPath).toBe("/board");
  });

  test("removes the listener on unmount", async () => {
    installDesktopBridge();
    await mount();
    await act(async () => root.unmount());
    expect(subscriptions[0]?.unsubscribed).toBe(true);
    root = createRoot(globalThis.document.getElementById("root") as HTMLElement);
  });
});
