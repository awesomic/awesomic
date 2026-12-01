import { afterAll, describe, expect, mock, test } from "bun:test";
import { resolve } from "node:path";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as uiActual from "../../ui";

/**
 * "Client task · Acme" marks a talent's view of a client's project or chat. Where the row has room
 * (desktop Recents) it is words that give way to the name; in the narrow sidebar rail, the phone
 * drawer and the phone Recents row a cut-off "Client task · Br…" would drop the client's name, so it
 * is a fixed glyph that names the client in its tooltip and accessible name.
 */

// Bun's mock.module() is process-global: keep the real module and put it back in afterAll.
const realUi = { ...uiActual };
// Radix tooltips cannot mount in the test DOM; render the content inline so its text is checkable.
mock.module("@/components/ui", () => ({
  ...realUi,
  Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children?: ReactNode }) => <span data-testid="tooltip">{children}</span>,
}));
afterAll(() => {
  mock.module("@/components/ui", () => realUi);
});

const { ClientTaskLabel } = await import("../client-task-label");

const classesOf = (element: Element | null) => (element?.getAttribute("class") ?? "").split(/\s+/);

function render(clientName: string | null, variant?: "text" | "icon") {
  const html = renderToStaticMarkup(<ClientTaskLabel clientName={clientName} variant={variant} />);
  return { html, document: parseHTML(`<!doctype html><html><body>${html}</body></html>`).document };
}

describe("ClientTaskLabel", () => {
  test("the text variant names the client and gives way to the row's name", () => {
    const { document } = render("Acme");
    const label = document.querySelector("span");
    expect(label?.textContent).toBe("Client task · Acme");
    expect(classesOf(label)).toEqual(expect.arrayContaining(["min-w-0", "basis-0", "grow-100", "truncate"]));
    expect(document.querySelector("svg")).toBeNull();
  });

  test("the icon variant keeps its size, names the client for assistive tech and in its tooltip", () => {
    const { document } = render("Acme", "icon");
    const marker = document.querySelector('[data-testid="client-task-label"]');
    expect(marker?.getAttribute("role")).toBe("img");
    expect(marker?.getAttribute("aria-label")).toBe("Client task · Acme");
    expect(classesOf(marker)).toContain("shrink-0");
    expect(classesOf(marker)).not.toContain("truncate");
    expect(marker?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    // The glyph carries no words a narrow row could cut; the tooltip has the whole label.
    expect(marker?.textContent).toBe("");
    expect(document.querySelector('[data-testid="tooltip"]')?.textContent).toBe("Client task · Acme");
  });

  test("renders nothing outside a client project, in either variant", () => {
    expect(render(null).html).toBe("");
    expect(render("  ", "icon").html).toBe("");
  });

  // Tripwire, not a layout proof: the sidebar and Recents rows are too large to render here.
  // The rail, the phone drawer and the phone Recents row (a real title leaves it no width) must use
  // the icon; the desktop Recents row, which has room, the words.
  test("narrow rows use the icon and the desktop Recents row the words", async () => {
    const usages = async (path: string) =>
      (await Bun.file(resolve(import.meta.dir, "..", path)).text()).match(/<ClientTaskLabel[^>]*>/g) ?? [];
    const sidebar = await usages("personal-sidebar-view.tsx");
    expect(sidebar.length).toBe(2);
    for (const usage of sidebar) expect(usage).toContain('variant="icon"');
    const [phone, ...morePhone] = await usages("recents-mobile/MobileGenerationRow.tsx");
    expect(morePhone).toEqual([]);
    expect(phone).toContain('variant="icon"');
    const [desktop, ...moreDesktop] = await usages("GenerationRow.tsx");
    expect(moreDesktop).toEqual([]);
    expect(desktop).not.toContain('variant="icon"');
  });
});
