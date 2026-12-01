import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, type NavigateFunction, useNavigate } from "react-router-dom";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import * as uiActual from "../../ui";

installStoragePolyfills();

// Bun's mock.module() is process-global: keep a copy of the real module and put it
// back in afterAll so sibling files in the same CI process render the real primitives.
const realUi = { ...uiActual };
// Radix portals and tooltips cannot mount in the test DOM; render them inline.
const passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
/** Counts renders of the action row's buttons, which re-render whenever the row does. */
let buttonRenders = 0;
/** Whether the ⋯ menu's content is mounted; Radix unmounts it while the menu is closed. */
let menuOpen = true;
mock.module("@/components/ui", () => ({
  ...realUi,
  Button: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => {
    buttonRenders += 1;
    return <button {...props}>{children}</button>;
  },
  Tooltip: passthrough,
  TooltipTrigger: passthrough,
  TooltipContent: () => null,
  DropdownMenu: passthrough,
  DropdownMenuTrigger: passthrough,
  DropdownMenuContent: ({ children }: { children?: ReactNode }) =>
    menuOpen ? <div role="menu">{children}</div> : null,
  DropdownMenuItem: ({ children, onSelect }: { children?: ReactNode; onSelect?: (event: Event) => void }) => (
    <button type="button" role="menuitem" onClick={() => onSelect?.(new Event("select"))}>
      {children}
    </button>
  ),
  ConfirmDialog: () => null,
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: passthrough,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: passthrough,
  DialogHeader: passthrough,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  RadioGroup: passthrough,
  RadioGroupItem: () => null,
  Label: passthrough,
  Textarea: () => null,
}));

const { useAuthStore } = await import("../../../stores/auth-store");
const { useTaskStore } = await import("../../../stores/task-store");
const { MessageCopyButton } = await import("../MessageActions");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

function setupDom(nativeShell: boolean): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  if (nativeShell) {
    Object.assign(window, {
      __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] },
    });
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent ?? window.Event,
  });
  const container = window.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return container as unknown as HTMLElement;
}

async function render(options: { nativeShell: boolean; align: "start" | "end"; taskId?: string }) {
  const container = setupDom(options.nativeShell);
  await act(async () => {
    root?.render(
      <MemoryRouter>
        <MessageCopyButton
          sessionId="session-1"
          messageId="message-1"
          text="Hello"
          align={options.align}
          idleLabel="Copy response"
          copiedLabel="Response copied"
          idleTooltip="Copy response"
          sessionStatus="idle"
          resetMode="hidden"
          {...(options.taskId ? { taskId: options.taskId } : {})}
        />
      </MemoryRouter>,
    );
  });
  return container;
}

function menuItems(container: Element): string[] {
  return [...container.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent ?? "");
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  // linkedom's window falls through to globalThis, so the shell handshake must not outlive its test.
  delete (window as Window & { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
  delete (globalThis as { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
});

afterAll(() => {
  menuOpen = true;
  useAuthStore.setState({ user: null, token: null });
  mock.module("@/components/ui", () => realUi);
  mock.restore();
});

function reportButton(container: Element): HTMLElement | null {
  return container.querySelector('button[aria-label="Report response"]');
}

describe("Report response on an AI reply", () => {
  useAuthStore.setState({ user: { id: "viewer-1", email: "v@example.test", name: "V" } as never, token: "t" });

  test("the web shows Report response right in the reply's action row, not in the menu", async () => {
    const container = await render({ nativeShell: false, align: "start", taskId: "task-1" });
    expect(reportButton(container)).not.toBeNull();
    expect(menuItems(container)).toEqual(["Duplicate chat"]);
  });

  test("the iOS app shows the same Report response button", async () => {
    const container = await render({ nativeShell: true, align: "start", taskId: "task-1" });
    expect(reportButton(container)).not.toBeNull();
    expect(menuItems(container)).toEqual(["Duplicate chat"]);
  });

  test("a signed-out viewer gets no report button", async () => {
    useAuthStore.setState({ user: null, token: null });
    try {
      const container = await render({ nativeShell: false, align: "start", taskId: "task-1" });
      expect(reportButton(container)).toBeNull();
    } finally {
      useAuthStore.setState({ user: { id: "viewer-1", email: "v@example.test", name: "V" } as never, token: "t" });
    }
  });

  test("Report response shows even when the reply has no menu", async () => {
    const container = await render({ nativeShell: true, align: "start" });
    expect(reportButton(container)).not.toBeNull();
    expect(container.querySelector('[aria-label="More actions"]')).toBeNull();
  });

  test("the user's own prompt is never reportable", async () => {
    const container = await render({ nativeShell: false, align: "end", taskId: "task-1" });
    expect(reportButton(container)).toBeNull();
  });

  test("a user prompt has no More menu, so it never offers Duplicate chat", async () => {
    const container = await render({ nativeShell: false, align: "end", taskId: "task-1" });
    expect(container.querySelector('[aria-label="More actions"]')).toBeNull();
    expect(menuItems(container)).toEqual([]);
  });

  test("Report response opens the shared reason sheet for this message", async () => {
    const container = await render({ nativeShell: true, align: "start", taskId: "task-1" });
    await act(async () => {
      reportButton(container)?.click();
    });
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain("Report this response");
  });
});

describe("Rendering cost", () => {
  test("a navigation does not re-render the action row: one sits under every message of a long chat", async () => {
    const container = setupDom(false);
    let navigate: NavigateFunction | null = null;
    function NavigateProbe() {
      navigate = useNavigate();
      return null;
    }
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/tasks/task-1"]}>
          <NavigateProbe />
          <MessageCopyButton
            sessionId="session-1"
            messageId="message-1"
            text="Hello"
            align="start"
            idleLabel="Copy response"
            copiedLabel="Response copied"
            idleTooltip="Copy response"
            sessionStatus="idle"
            resetMode="active"
          />
        </MemoryRouter>,
      );
    });
    expect(container.querySelector('button[aria-label="Copy response"]')).not.toBeNull();
    const afterMount = buttonRenders;

    await act(async () => {
      navigate?.("/tasks/task-1?view=files");
    });
    await act(async () => {
      navigate?.("/tasks/task-2");
    });
    expect(buttonRenders).toBe(afterMount);
  });
});

describe("Duplicate chat", () => {
  test("closing the menu mid-duplicate does not offer a second duplicate", async () => {
    const realDuplicateTask = useTaskStore.getState().duplicateTask;
    let calls = 0;
    useTaskStore.setState({
      duplicateTask: () => {
        calls += 1;
        return new Promise(() => {});
      },
    });
    try {
      const container = setupDom(false);
      Object.assign(window, { location: { href: "http://localhost/tasks/task-1" }, open: () => null });
      const show = () =>
        act(async () => {
          root?.render(
            <MemoryRouter>
              <MessageCopyButton
                sessionId="session-1"
                messageId="message-1"
                text="Hello"
                align="start"
                idleLabel="Copy response"
                copiedLabel="Response copied"
                idleTooltip="Copy response"
                sessionStatus="idle"
                resetMode="hidden"
                taskId="task-1"
              />
            </MemoryRouter>,
          );
        });
      const item = () => container.querySelector('[role="menuitem"]') as HTMLElement | null;
      await show();
      await act(async () => item()?.click());
      expect(item()?.textContent).toBe("Duplicating…");

      // The menu closes (an outside click) and opens again while the copy is still being made.
      menuOpen = false;
      await show();
      expect(item()).toBeNull();
      menuOpen = true;
      await show();
      expect(item()?.textContent).toBe("Duplicating…");
      await act(async () => item()?.click());
      expect(calls).toBe(1);
    } finally {
      menuOpen = true;
      useTaskStore.setState({ duplicateTask: realDuplicateTask });
    }
  });
});
