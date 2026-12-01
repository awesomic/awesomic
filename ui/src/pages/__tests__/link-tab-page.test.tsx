import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { LINK_TAB_IFRAME_SANDBOX } from "../../lib/external-link-url";
import { useTabsStore } from "../../stores/tabs-store";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { LinkTabPage } from "../LinkTabPage";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let doc: Document | null = null;

async function render(path: string): Promise<Document> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/link" element={<LinkTabPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await Promise.resolve();
  });
  doc = document as unknown as Document;
  return doc;
}

describe("LinkTabPage", () => {
  beforeEach(() => useTabsStore.setState({ tabs: [], activeTabId: null }));
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
  });

  test("the sandbox policy constant stays closed", () => {
    expect(LINK_TAB_IFRAME_SANDBOX).toBe("allow-scripts");
  });

  test("uses the constrained iframe policy for an admitted URL", async () => {
    const admitted = "https://example.com/docs";
    const path = `/link?url=${encodeURIComponent(admitted)}`;
    useTabsStore.setState({ tabs: [{ id: "link-1", kind: "link", path }], activeTabId: "link-1" });
    const document = await render(path);
    const iframe = document.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    // referrerPolicy is set as a DOM property by React and linkedom cannot
    // observe it; the sandbox attribute above is the load-bearing assertion.
    expect(document.body.textContent).toContain("example.com");
  });

  test("fails closed for a foreign deep-link, keeping the browser escape", async () => {
    const document = await render(`/link?url=${encodeURIComponent("https://foreign.example")}`);
    expect(document.querySelector("iframe")).toBeNull();
    expect(document.body.textContent).toContain("opened here");
    expect(document.body.textContent).toContain("Open in browser");
  });

  test("gate-rejected URL renders no iframe and no browser button", async () => {
    const document = await render(`/link?url=${encodeURIComponent("javascript:alert(1)")}`);
    expect(document.querySelector("iframe")).toBeNull();
    expect(document.body.textContent).toContain("opened here");
    expect(document.body.textContent).not.toContain("Open in browser");
  });
});
