import { afterEach, describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { DeferredTooltip, pathWithin, tooltipIntent } from "../deferred-tooltip";
import { TooltipProvider } from "../tooltip";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
});

async function mount(node: React.ReactElement) {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    navigator: window.navigator,
    CustomEvent: window.CustomEvent,
  });
  // The DOM shim has no focus: track the focused element and fire the focusin React listens for.
  let focused: Element | null = null;
  Object.defineProperty(document, "activeElement", { configurable: true, get: () => focused ?? document.body });
  window.HTMLElement.prototype.focus = function focus(this: HTMLElement) {
    if (this.tagName !== "BUTTON" && !this.hasAttribute("tabindex")) return;
    focused = this;
    this.dispatchEvent(new window.Event("focusin", { bubbles: true }));
  };
  const container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  await act(async () => root?.render(<TooltipProvider>{node}</TooltipProvider>));
  return { document, container };
}

describe("DeferredTooltip", () => {
  it("renders the trigger alone until someone reaches for it", () => {
    const html = renderToStaticMarkup(
      <DeferredTooltip content="Copy">
        <button type="button" aria-label="Copy response">
          copy
        </button>
      </DeferredTooltip>,
    );
    expect(html).toBe('<button type="button" aria-label="Copy response">copy</button>');
  });

  it("arms on a mouse or pen arriving and on keyboard focus, never on a touch or a tap's focus", () => {
    expect(tooltipIntent("pointer", "mouse")).toBe("pointer");
    expect(tooltipIntent("pointer", "pen")).toBe("pointer");
    expect(tooltipIntent("pointer", "touch")).toBeNull();
    expect(tooltipIntent("focus", true)).toBe("focus");
    expect(tooltipIntent("focus", false)).toBeNull();
  });

  it("finds a focused button inside a wrapper by its position, so the remounted one can take focus back", async () => {
    const { container } = await mount(
      <span>
        <i />
        <button type="button">reset</button>
      </span>,
    );
    const wrapper = container.querySelector("span") as Element;
    const button = container.querySelector("button") as Element;
    expect(pathWithin(wrapper, button)).toEqual([1]);
    expect(pathWithin(wrapper, wrapper)).toEqual([]);
    expect(pathWithin(button, wrapper)).toBeNull();
  });

  it("keyboard focus on a button wrapped in a span stays on that button once the tooltip arms", async () => {
    const { document, container } = await mount(
      <DeferredTooltip content="Reset to here">
        <span className="inline-flex">
          <button type="button" aria-label="Reset chat to this message">
            reset
          </button>
        </span>
      </DeferredTooltip>,
    );
    const before = container.querySelector("button") as HTMLElement;
    await act(async () => before.focus());
    const after = container.querySelector("button") as HTMLElement;
    expect(after.closest("[data-slot='tooltip-trigger']")).not.toBeNull();
    expect(document.activeElement).toBe(after);
  });
});
