import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";

const navigate = mock();

mock.module("react-router-dom", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => navigate,
  useLocation: () => ({ pathname: "/explore/p/project-1", state: { backgroundLocation: "/explore" } }),
}));

mock.module("@/components/ui", () => ({
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
  Dialog: ({ children, onOpenChange }: { children: ReactNode; onOpenChange: (open: boolean) => void }) => {
    useEffect(() => {
      const close = (event: KeyboardEvent) => event.key === "Escape" && onOpenChange(false);
      document.addEventListener("keydown", close);
      return () => document.removeEventListener("keydown", close);
    }, [onOpenChange]);
    return children;
  },
  DialogContent: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div role="dialog" className={className}>
      {children}
    </div>
  ),
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  DialogHeader: ({ children }: { children: ReactNode }) => <header>{children}</header>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h1>{children}</h1>,
}));

mock.module("@/components/ui/mobile-bottom-back-button", () => ({
  MobileBottomBackButton: ({ label, onClick }: { label: string; onClick: () => void }) => (
    <button type="button" onClick={onClick}>
      {label}
    </button>
  ),
}));

const { ExploreDetailDialog } = await import("../ExploreDetailDialog");
const { ExploreDetailLayout } = await import("../ExploreDetailLayout");
const { ExploreStage } = await import("../ExploreStage");

function setup(): { root: Root; document: Document; window: Window } {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document: dom.document,
    window: dom.window,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    SVGElement: dom.window.SVGElement,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = dom.document.getElementById("root");
  if (!container) throw new Error("missing root");
  return {
    root: createRoot(container),
    document: dom.document as unknown as Document,
    window: dom.window as unknown as Window,
  };
}

describe("ExploreDetailDialog", () => {
  let root: Root | null = null;
  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
    navigate.mockClear();
  });

  test("keeps the tall desktop stage, and Escape returns to Explore", async () => {
    const dom = setup();
    root = dom.root;
    await act(async () => {
      root?.render(
        <ExploreDetailDialog title="Launch site">
          <ExploreStage>
            <div>Preview</div>
          </ExploreStage>
        </ExploreDetailDialog>,
      );
    });

    const dialog = dom.document.querySelector("[role='dialog']");
    const stage = dom.document.querySelector("[data-testid='explore-detail-stage']");
    const headerActions = dom.document.querySelector("header > div");
    const copyLink = [...dom.document.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Copy link"),
    );
    expect(dialog?.className).toContain("max-w-full!");
    expect(dialog?.className).toContain("overflow-x-hidden");
    // The theme's unlayered `.cn-dialog-content { display: grid }` outranks plain `flex`; without `flex!` the
    // scroll area grows to its content on sm+ and the dialog clips it instead of scrolling.
    expect(dialog?.className).toContain("flex!");
    expect(dialog?.className).toContain("not-phone:max-h-[92dvh]");
    expect(stage?.className).toContain("lg:min-h-[60dvh]");
    expect(headerActions?.className).toContain("pr-12");
    expect(copyLink?.className).toContain("shrink-0");
    // One source for the scroll area's bottom padding, which the trend detail's sticky phone bar offsets by.
    const scroller = stage?.closest(".overflow-y-auto");
    expect(scroller?.className).toContain("pb-(--explore-detail-scroll-pb)");
    expect(scroller?.className).toContain("[--explore-detail-scroll-pb:calc(var(--app-inset-bottom)+5rem)]");
    expect(scroller?.className).toContain("not-phone:[--explore-detail-scroll-pb:--spacing(6)]");

    const escapeKey = new dom.window.Event("keydown", { bubbles: true });
    Object.defineProperty(escapeKey, "key", { value: "Escape" });
    await act(async () => dom.document.dispatchEvent(escapeKey));
    expect(navigate).toHaveBeenCalledWith(-1);
  });

  test("stacks the shared detail layout into one shrinkable column below the desktop breakpoint", async () => {
    const dom = setup();
    root = dom.root;
    await act(async () => {
      root?.render(
        <ExploreDetailLayout
          stage={<ExploreStage>Preview</ExploreStage>}
          title={<span>A title that must fit on a phone</span>}
          description="A description that must wrap instead of widening the detail surface."
          trust={<div>Trust</div>}
        />,
      );
    });

    const layout = dom.document.querySelector("#root > div");
    const aside = dom.document.querySelector("aside");
    expect(layout?.className).toContain("grid-cols-1");
    expect(layout?.className).toContain("min-w-0");
    expect(layout?.className).toContain("lg:grid-cols-[minmax(0,1fr)_20rem]");
    expect(layout?.className).not.toContain("min-w-[");
    expect(aside?.className).toContain("max-w-full");
  });
});

afterAll(() => mock.restore());
