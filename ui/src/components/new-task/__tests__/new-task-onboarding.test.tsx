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

describe("NewTaskOnboarding", () => {
  let root: Root | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
  });

  async function render(onFinish: (outcome: string) => void) {
    const dom = setupDom();
    root = dom.root;
    await act(async () => {
      root?.render(<NewTaskOnboarding open onFinish={onFinish} />);
      await Promise.resolve();
    });
    return dom;
  }

  async function nextUntil(dom: { document: Document }, done: () => boolean): Promise<void> {
    for (let step = 0; step < 10 && !done(); step += 1) {
      await act(async () => buttonWithText(dom.document, "Next").click());
    }
  }

  it("walks every story and ends on Explore examples or Write a prompt", async () => {
    const onFinish = mock();
    const dom = await render(onFinish);
    const title = () => dom.document.querySelector("h2")?.textContent;
    const onLastStory = () =>
      [...dom.document.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Write a prompt");

    expect(title()).toBe("Hand off any task");
    expect(buttonWithText(dom.document, "Back").className).toContain("invisible");
    await act(async () => buttonWithText(dom.document, "Next").click());
    const second = title();
    expect(second).not.toBe("Hand off any task");
    await act(async () => buttonWithText(dom.document, "Back").click());
    expect(title()).toBe("Hand off any task");
    const seen = [title()];
    while (!onLastStory() && seen.length < 10) {
      await act(async () => buttonWithText(dom.document, "Next").click());
      seen.push(title());
    }
    expect(seen[1]).toBe(second);
    const progress = dom.document.querySelector("[role='progressbar']");
    expect(progress?.getAttribute("aria-valuenow")).toBe(String(seen.length));
    expect(progress?.getAttribute("aria-valuemax")).toBe(String(seen.length));
    expect(dom.document.body.textContent).not.toContain("coming soon");
    expect(dom.document.querySelector("a[href*='todesktop']")).toBeNull();
    await act(async () => buttonWithText(dom.document, "Explore examples").click());
    await act(async () => buttonWithText(dom.document, "Write a prompt").click());

    expect(onFinish.mock.calls).toEqual([["explore"], ["write"]]);
  });

  it("links Import your memory from the memory story body", async () => {
    const onFinish = mock();
    const dom = await render(onFinish);
    await nextUntil(dom, () => dom.document.querySelector("h2")?.textContent === "Bring your memory with you");
    expect(dom.document.querySelector("h2")?.textContent).toBe("Bring your memory with you");
    await act(async () => buttonWithText(dom.document, "Import your memory").click());
    expect(onFinish).toHaveBeenCalledWith("memory");
  });

  it("treats Skip and Escape as a skip", async () => {
    const onFinish = mock();
    const dom = await render(onFinish);

    await act(async () => buttonWithText(dom.document, "Skip").click());
    const escapeEvent = new dom.window.Event("keydown", { bubbles: true });
    Object.defineProperty(escapeEvent, "key", { value: "Escape" });
    await act(async () => dom.document.dispatchEvent(escapeEvent));

    expect(onFinish.mock.calls).toEqual([["skip"], ["skip"]]);
  });
});

afterAll(() => mock.restore());
