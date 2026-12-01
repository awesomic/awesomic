import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { MarketingFooter, MarketingNav } from "../MarketingShell";

const internalAdmission = await import("../../../lib/internal-admission");

afterEach(() => mock.restore());

function renderNavigation(mode: "public" | "invite-only") {
  spyOn(internalAdmission, "useInternalAdmissionMode").mockReturnValue(mode);
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.getElementById("root");
  if (!container) throw new Error("missing root");
  const root = createRoot(container);
  act(() =>
    root.render(
      <MemoryRouter>
        <MarketingNav />
      </MemoryRouter>,
    ),
  );
  return { container, root };
}

describe("MarketingNav", () => {
  test("uses the primary local Awesomic wordmark", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <MarketingNav />
      </MemoryRouter>,
    );

    expect(html).toContain('src="/awesomic-logo.svg"');
    expect(html).not.toContain("Awesomic%20studio%20logo.svg");
  });

  test("invite-only mode suppresses Marketplace in desktop, mobile, and footer navigation", () => {
    const { container, root } = renderNavigation("invite-only");
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Toggle menu"]')?.click());

    expect(container.textContent).not.toContain("Talent Marketplace");
    expect(
      renderToStaticMarkup(
        <MemoryRouter>
          <MarketingFooter />
        </MemoryRouter>,
      ),
    ).not.toContain("Talent Marketplace");
    act(() => root.unmount());
  });

  test("public mode retains Marketplace in desktop, mobile, and footer navigation", () => {
    const { container, root } = renderNavigation("public");
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Toggle menu"]')?.click());

    expect(container.textContent?.match(/Talent Marketplace/g)).toHaveLength(2);
    expect(
      renderToStaticMarkup(
        <MemoryRouter>
          <MarketingFooter />
        </MemoryRouter>,
      ),
    ).toContain("Talent Marketplace");
    act(() => root.unmount());
  });
});
