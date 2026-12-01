import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import type { PersonalConnectionMark } from "../../../api/agent-session";
import { TooltipProvider } from "../../ui";
import { PersonalConnectionRing } from "../PersonalConnectionRing";
import { UsedAppIcons } from "../UsedAppIcons";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

function render(mark: PersonalConnectionMark | null, appName = "Gmail"): HTMLElement {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MouseEvent: window.MouseEvent,
    navigator: window.navigator,
    requestAnimationFrame: (cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
  });
  const container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  act(() => {
    root?.render(
      <TooltipProvider delayDuration={0}>
        <PersonalConnectionRing mark={mark} appName={appName}>
          <span data-testid="logo">G</span>
        </PersonalConnectionRing>
      </TooltipProvider>,
    );
  });
  return container;
}

function pointer(target: Element, type: string, pointerType: "mouse" | "touch"): void {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  Object.defineProperty(event, "button", { value: 0 });
  act(() => {
    target.dispatchEvent(event);
  });
}

function tap(target: Element): void {
  pointer(target, "pointerdown", "touch");
  act(() => {
    target.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));
  });
}

/** The primitive's own open state on its trigger: `closed`, or `instant-open` / `delayed-open`. */
const isOpen = (ring: Element) => ring.getAttribute("data-state")?.endsWith("open") === true;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

const MARK: PersonalConnectionMark = { kind: "app", ownerName: "Alex Rivera" };
const COPY = "Personal app — Gmail is using Alex Rivera's own connection in a shared project.";

describe("PersonalConnectionRing", () => {
  test("rings the logo with the success token and names whose connection it is", () => {
    const container = render(MARK);
    const ring = container.querySelector("[data-personal-connection='app']");
    expect(ring?.className).toContain("ring-success");
    expect(ring?.getAttribute("aria-label")).toBe(COPY);
    expect(ring?.querySelector("[data-testid='logo']")).not.toBeNull();
  });

  test("hovering shows the tooltip", async () => {
    const container = render(MARK);
    const ring = container.querySelector("[data-personal-connection]");
    if (!ring) throw new Error("missing ring");
    expect(isOpen(ring)).toBe(false);
    pointer(ring, "pointermove", "mouse");
    // The primitive opens a hover after its (zero) delay timer.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(isOpen(ring)).toBe(true);
  });

  test("a tap opens the tooltip and a second tap closes it", () => {
    const container = render(MARK);
    const ring = container.querySelector("[data-personal-connection]");
    if (!ring) throw new Error("missing ring");
    // A finger passing over the logo is not a hover.
    pointer(ring, "pointermove", "touch");
    expect(isOpen(ring)).toBe(false);
    tap(ring);
    expect(isOpen(ring)).toBe(true);
    tap(ring);
    expect(isOpen(ring)).toBe(false);
  });

  test("an unmarked call renders the logo alone", () => {
    const container = render(null);
    expect(container.querySelector("[data-personal-connection]")).toBeNull();
    expect(container.querySelector("[data-testid='logo']")).not.toBeNull();
  });
});

describe("UsedAppIcons", () => {
  const personal = new Map([["gmail", MARK]]);
  const stack = (explainPersonal: boolean) =>
    renderToString(
      <TooltipProvider>
        <UsedAppIcons toolkits={["gmail", "slack"]} personal={personal} explainPersonal={explainPersonal} />
      </TooltipProvider>,
    );

  test("a reply footer rings the personal app and explains it; the other app stays plain", () => {
    const html = stack(true);
    expect(html.match(/data-personal-connection="app"/g)).toHaveLength(1);
    expect(html).toContain("Gmail (personal)");
    // Buttons inside an `img` role are hidden from screen readers.
    expect(html).toContain('role="group"');
  });

  test("inside another button the ring is drawn without a second button", () => {
    const html = stack(false);
    expect(html).toContain("ring-success");
    expect(html).not.toContain("<button");
  });
});
