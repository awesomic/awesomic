import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

// The real store, set to signed out: a mock.module here would replace the store for every later
// test file in the same process (BackgroundChatNotifications lost `setState` in CI). The silent
// Marketplace sign-in needs no mock either: this DOM has no storage, so it is never eligible.
const { useAuthStore } = await import("@/stores/auth-store");
const { ProtectedRoute, signedOutLoginPath } = await import("../ProtectedRoute");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

function LocationProbe() {
  const location = useLocation();
  const returnTo = new URLSearchParams(location.search).get("returnTo");
  return (
    <output data-testid="location">
      {location.pathname}|{location.search}|{returnTo ?? ""}
    </output>
  );
}

async function renderAt(path: string): Promise<HTMLElement> {
  useAuthStore.setState({ user: null, isLoading: false });
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    Element: window.Element,
    Node: window.Node,
    SVGElement: window.SVGElement,
  });
  Object.defineProperty(window, "history", { configurable: true, value: { state: { idx: 0 } } });
  const container = window.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={[path]}>
        <LocationProbe />
        <Routes>
          <Route
            path="/settings/billing"
            element={
              <ProtectedRoute>
                <section data-testid="billing">Billing</section>
              </ProtectedRoute>
            }
          />
          <Route path="/login" element={<section data-testid="login">Sign in</section>} />
        </Routes>
      </MemoryRouter>,
    );
    await Promise.resolve();
  });
  return container as unknown as HTMLElement;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe("a signed-out visit to a guarded page", () => {
  test("goes to the sign-in page carrying the attempted path", async () => {
    const container = await renderAt("/settings/billing");

    expect(container.querySelector('[data-testid="login"]')).not.toBeNull();
    const probe = container.querySelector('[data-testid="location"]')?.textContent ?? "";
    const [pathname, search, returnTo] = probe.split("|");
    expect(pathname).toBe("/login");
    expect(search.startsWith("?returnTo=")).toBe(true);
    expect(returnTo).toBe("/settings/billing");
  });

  test("keeps the attempted query on the path it hands over", async () => {
    const container = await renderAt("/settings/billing?tab=plans");

    const probe = container.querySelector('[data-testid="location"]')?.textContent ?? "";
    expect(probe.split("|")[2]).toBe("/settings/billing?tab=plans");
  });
});

describe("the sign-in address for a signed-out visit", () => {
  test("a docs referral on a guarded URL keeps the attempted page and carries the referral along", () => {
    const login = signedOutLoginPath("/settings/billing", "?ref=docs&topic=plans-and-credits");
    const params = new URLSearchParams(login.slice(login.indexOf("?") + 1));
    expect(login.startsWith("/login?")).toBe(true);
    // The guarded page wins after sign-in, not the docs fallback to the composer.
    expect(params.get("returnTo")).toBe("/settings/billing?ref=docs&topic=plans-and-credits");
    expect(params.get("ref")).toBe("docs");
    expect(params.get("topic")).toBe("plans-and-credits");
  });

  test("without a docs referral it is just the attempted page", () => {
    expect(signedOutLoginPath("/settings/billing", "?tab=plans")).toBe(
      `/login?${new URLSearchParams({ returnTo: "/settings/billing?tab=plans" }).toString()}`,
    );
  });

  test("a page meant for new people sends them to signup, and back", () => {
    expect(signedOutLoginPath("/workshop/demo-event", "", "/signup")).toBe(
      `/signup?${new URLSearchParams({ returnTo: "/workshop/demo-event" }).toString()}`,
    );
  });
});
