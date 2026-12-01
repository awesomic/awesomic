import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { BrowserBlockedPanel, BrowserClosedPanel, BrowserCrashedOverlay } from "../BrowserStatePanels";
import { type MountedDom, mountDom } from "./browser-test-kit";

function buttonNamed(document: Document, name: string): HTMLElement | null {
  return ([...document.querySelectorAll("button")].find((element) => element.textContent?.trim() === name) ??
    null) as HTMLElement | null;
}

describe("browser state panels", () => {
  let dom: MountedDom;

  beforeEach(() => {
    dom = mountDom();
  });

  afterEach(async () => {
    await dom.unmount();
  });

  test("a blocked address says Awesomic keeps it out, offers the person's own browser, and goes back", async () => {
    let back = 0;
    await dom.render(<BrowserBlockedPanel host="demo.sites.example.com" onGoBack={() => (back += 1)} />);
    const text = dom.document.body.textContent ?? "";
    // Announced when it replaces the page, like any other failure.
    expect(dom.document.querySelector('[data-browser-blocked="demo.sites.example.com"]')?.getAttribute("role")).toBe(
      "alert",
    );
    expect(text).toContain("Awesomic keeps demo.sites.example.com out of the in-app browser");
    expect(text).toContain("so it opens only in your own browser.");
    expect(buttonNamed(dom.document, "Open in your browser")).not.toBeNull();
    await act(async () => buttonNamed(dom.document, "Go back")?.click());
    expect(back).toBe(1);
  });

  test("a tab not in the person's browser says so without guessing who closed it", async () => {
    await dom.render(
      <BrowserClosedPanel url="https://example.com/" onReopen={() => undefined} onNewTab={() => undefined} />,
    );
    const text = dom.document.body.textContent ?? "";
    expect(text).toContain("This tab isn't open in your browser");
    expect(text).not.toContain("was closed on another device");
  });

  test("a stopped page is announced", async () => {
    await dom.render(<BrowserCrashedOverlay onReload={() => undefined} />);
    expect(dom.document.querySelector("[role=alert]")?.textContent).toContain("This page stopped.");
  });
});
