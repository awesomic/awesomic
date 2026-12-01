import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();
const { ShowcasePage } = await import("../ShowcasePage");
const { TrendPreviewPage } = await import("../TrendPreviewPage");
const { useAuthStore } = await import("@/stores/auth-store");

const originalGlobals = { document: globalThis.document, window: globalThis.window };
let root: Root;
let container: HTMLElement;

function setGlobals(values: Record<string, unknown>) {
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
}

beforeEach(() => {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  setGlobals({ document: dom.document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true });
  container = dom.document.getElementById("root") as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  setGlobals(originalGlobals);
});

function Landed() {
  const location = useLocation();
  return <p data-landed>{`${location.pathname}${location.search}`}</p>;
}

async function land(entry: string, path: string, element: ReactNode): Promise<string | null> {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path={path} element={element} />
          <Route path="*" element={<Landed />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  return container.querySelector("[data-landed]")?.textContent ?? null;
}

describe("trend compat and preview routes", () => {
  test("/showcase/:id opens the protected detail page instead of the old full-screen live page", async () => {
    expect(await land("/showcase/item-1?ref=chat", "/showcase/:itemId", <ShowcasePage />)).toBe(
      "/explore/p/item-1?ref=chat",
    );
  });

  test("a signed-out visitor asking for the private preview lands on the public detail page", async () => {
    useAuthStore.setState({ user: null, isLoading: false });
    expect(await land("/trends/item-1/preview", "/trends/:itemId/preview", <TrendPreviewPage />)).toBe(
      "/explore/p/item-1",
    );
  });

  test("the private preview waits for the session restore before deciding where to send the visitor", async () => {
    useAuthStore.setState({ user: null, isLoading: true });
    expect(await land("/trends/item-1/preview", "/trends/:itemId/preview", <TrendPreviewPage />)).toBeNull();
    expect(container.querySelector("[data-trend-preview-auth]")).not.toBeNull();
  });
});
