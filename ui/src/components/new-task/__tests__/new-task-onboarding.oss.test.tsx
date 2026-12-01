import { afterAll, afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as uiComponents from "../../ui";

mock.module("@/components/ui", () => ({
  ...uiComponents,
  Button: ({
    children,
    className,
    asChild,
    ...props
  }: { children: ReactNode; className?: string; asChild?: boolean } & Record<string, unknown>) =>
    asChild ? (
      children
    ) : (
      <button type="button" className={className} {...props}>
        {children}
      </button>
    ),
  Dialog: ({
    children,
    onOpenChange,
    open,
  }: {
    children: ReactNode;
    onOpenChange: (open: boolean) => void;
    open: boolean;
  }) => {
    useEffect(() => {
      const closeOnEscape = (event: KeyboardEvent) => event.key === "Escape" && onOpenChange(false);
      document.addEventListener("keydown", closeOnEscape);
      return () => document.removeEventListener("keydown", closeOnEscape);
    }, [onOpenChange]);
    return open ? children : null;
  },
  DialogContent: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div data-slot="dialog-content" className={className}>
      {children}
    </div>
  ),
  DialogDescription: ({ children, className }: { children: ReactNode; className?: string }) => (
    <p className={className}>{children}</p>
  ),
  DialogTitle: ({ children, className }: { children: ReactNode; className?: string }) => (
    <h2 className={className}>{children}</h2>
  ),
  DialogHeader: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  DialogFooter: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  useIsMobile: () => false,
}));

const { NewTaskOnboarding } = await import("../new-task-onboarding");

function setupDom(): { root: Root; document: Document; window: Window } {
  const parsed = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document: parsed.document,
    window: parsed.window,
    navigator: parsed.window.navigator,
    HTMLElement: parsed.window.HTMLElement,
    HTMLButtonElement: parsed.window.HTMLButtonElement,
    Element: parsed.window.Element,
    Node: parsed.window.Node,
    SVGElement: parsed.window.SVGElement,
    Event: parsed.window.Event,
    CustomEvent: parsed.window.CustomEvent,
    KeyboardEvent: parsed.window.KeyboardEvent,
    MutationObserver: parsed.window.MutationObserver,
    getComputedStyle: (() => ({ animationName: "none" })) as unknown as typeof getComputedStyle,
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    },
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = parsed.document.getElementById("root");
  if (!container) throw new Error("missing root");
  return {
    root: createRoot(container),
    document: parsed.document as unknown as Document,
    window: parsed.window as unknown as Window,
  };
}

function buttonWithText(document: Document, text: string): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent?.trim() === text,
  );
  if (!button) throw new Error(`missing ${text} button`);
  return button;
}

// Public-only: the open-source welcome hands work to the agent only. No Talent switch, no
// teammate hand-off, no hosted cloud computer and no Cursor or OpenCode, on any story (hosted-surfaces + welcome-slides stubs).
describe("NewTaskOnboarding (open-source edition)", () => {
  let root: Root | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
  });

  it("shows no Talent switch or hosted-only copy on any story", async () => {
    const dom = setupDom();
    root = dom.root;
    await act(async () => {
      root?.render(<NewTaskOnboarding open onFinish={() => {}} />);
      await Promise.resolve();
    });
    const texts: string[] = [];
    const onLastStory = () =>
      [...dom.document.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Write a prompt");
    for (let step = 0; step < 10; step += 1) {
      texts.push(dom.document.body.textContent ?? "");
      expect(dom.document.querySelector("[aria-label='Talent']")).toBeNull();
      if (onLastStory()) break;
      await act(async () => buttonWithText(dom.document, "Next").click());
    }
    expect(onLastStory()).toBe(true);
    expect(texts.length).toBeGreaterThan(1);
    for (const text of texts) {
      expect(text).not.toMatch(/talent|teammate|auto-match|cloud computer|cursor|opencode/i);
    }
  });
});

afterAll(() => mock.restore());
