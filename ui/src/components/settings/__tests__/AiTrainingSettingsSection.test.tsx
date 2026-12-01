// Public-only test (open-source edition): the real account settings pane renders without the
// "Improve Awesomic AI" toggle and never asks the server for the training preference.
import { afterAll, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installInputCheckedPolyfill } from "../../../test-utils/input-checked-polyfill";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();
const { useAuthStore } = await import("../../../stores/auth-store");
const { AccountSettingsPanel } = await import("../AccountSettingsPanel");
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const requested: string[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = mock(async (input: RequestInfo | URL) => {
  const url = String(input);
  requested.push(url);
  if (url.endsWith("/user-blocks")) return Response.json({ blocks: [] });
  if (url.endsWith("/memory")) {
    return Response.json({ items: [], rendered_bytes: 0, rendered_limit_bytes: 40000, revision: 0 });
  }
  return Response.json({}, { status: 404 });
}) as unknown as typeof fetch;

afterAll(() => {
  globalThis.fetch = originalFetch;
  mock.restore();
});

describe("account settings in the open-source edition", () => {
  test("render without the Improve Awesomic AI toggle", async () => {
    useAuthStore.setState({
      user: { id: "user-1", email: "owner@example.test", name: "Owner", avatarUrl: null, profilePublic: true } as never,
      token: "token",
      isLoading: false,
    });
    const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      HTMLInputElement: window.HTMLInputElement,
      HTMLButtonElement: window.HTMLButtonElement,
      HTMLFormElement: window.HTMLFormElement,
      SVGElement: window.SVGElement,
      MouseEvent: window.MouseEvent ?? window.Event,
      Element: window.Element,
      Node: window.Node,
      Event: window.Event,
      navigator: window.navigator,
      getComputedStyle: (() => ({ animationName: "none" })) as unknown as typeof getComputedStyle,
    });
    installInputCheckedPolyfill(window);
    window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never;
    const container = window.document.getElementById("root") as unknown as HTMLElement;
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <AccountSettingsPanel />
        </MemoryRouter>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain("Delete account");
    expect(container.textContent).not.toContain("Improve Awesomic AI");
    expect(requested.some((url) => url.includes("/me/ai-training"))).toBe(false);
    act(() => root.unmount());
  });
});
