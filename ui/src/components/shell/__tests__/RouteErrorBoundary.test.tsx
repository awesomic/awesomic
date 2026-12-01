/**
 * The routed page's error boundary, and the part that is easy to get wrong.
 *
 * Wrapping the outlet is the obvious half. The half that decides whether the
 * user is actually rescued is clearing the error on navigation: React keeps a
 * boundary's error state until it is told otherwise, so a boundary that never
 * resets shows its error screen forever. The sidebar would still be there,
 * every link would still work, and every destination would still render the
 * same error — a working navigation that leads nowhere.
 *
 * The other half is what must NOT happen. Doing this with a React `key` clears
 * the error by recreating the subtree, which on the shell's outlet tears down
 * `AgentSessionProvider` and reopens its SSE session on every task switch. So
 * one test below counts mounts across a navigation, because the error-clearing
 * assertions alone pass either way and cannot tell the two apart.
 *
 * These render for real through `react-dom/client`, because `renderToString`
 * never calls `componentDidCatch` and so cannot see a boundary catch anything.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { CrashReference, chunkReloadDidNotLand } from "../ErrorBoundary";
import { RouteErrorBoundary } from "../RouteErrorBoundary";

const { document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
(globalThis as unknown as { document: Document }).document = document;
(globalThis as unknown as { window: Window }).window = document.defaultView as Window;
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Boom(): React.ReactElement {
  throw new Error("page exploded");
}

let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  if (host) host.innerHTML = "";
  // A chunk error here starts the app's reload; the page stays, so release it.
  chunkReloadDidNotLand();
});

/** Mounts a two-route app whose first route throws, and returns its container. */
function mountApp(initialPath: string): { container: HTMLElement; navigate: (to: string) => void } {
  host = document.getElementById("root") as HTMLElement;
  const container = document.createElement("div");
  host.appendChild(container);

  // A live router the test can drive, so navigation is the real thing rather
  // than a remount performed by the test itself.
  let navigateTo: ((to: string) => void) | null = null;
  function Capture() {
    navigateTo = useNavigate();
    return null;
  }

  mountedRoot = createRoot(container);
  act(() => {
    mountedRoot?.render(
      <MemoryRouter initialEntries={[initialPath]}>
        <Capture />
        <RouteErrorBoundary>
          <Routes>
            <Route path="/broken" element={<Boom />} />
            <Route path="/fine" element={<p>a working page</p>} />
          </Routes>
        </RouteErrorBoundary>
      </MemoryRouter>,
    );
  });
  return { container, navigate: (to) => act(() => navigateTo?.(to)) };
}

describe("RouteErrorBoundary", () => {
  test("catches a throwing page instead of letting it reach the app root", () => {
    const { container } = mountApp("/broken");
    expect(container.textContent).toContain("This page didn't load");
    // The thrown message is internal; the user quotes the report reference instead.
    expect(container.textContent).not.toContain("page exploded");
  });

  test("keeps the fallback inside the routed area, not over the whole viewport", () => {
    const { container } = mountApp("/broken");
    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    // A full-page fallback would claim the viewport height and cover the shell.
    expect(alert?.className ?? "").not.toContain("min-h-dvh");
  });

  test("clears the error when the user navigates to another page", () => {
    const { container, navigate } = mountApp("/broken");
    expect(container.textContent).toContain("This page didn't load");

    navigate("/fine");

    // Without the URL reset the boundary would still be showing its error
    // here, and the sidebar's links would all be dead ends.
    expect(container.textContent).toContain("a working page");
    expect(container.textContent).not.toContain("This page didn't load");
  });

  test("navigating into a page that throws reports the crash once", () => {
    // The usual way to reach a broken page is a click from a working one, so the
    // URL change and the crash land in the same update. Clearing the error then
    // would render the page again and send a second report for one crash.
    const { container, navigate } = mountApp("/fine");
    const originalConsoleError = console.error;
    let reports = 0;
    console.error = (...args: unknown[]) => {
      if (args[0] === "[somic] React error:") reports += 1;
    };
    try {
      navigate("/broken");
    } finally {
      console.error = originalConsoleError;
    }
    expect(container.textContent).toContain("This page didn't load");
    expect(reports).toBe(1);

    navigate("/fine");
    expect(container.textContent).toContain("a working page");
  });

  test("a page whose code failed to download offers a reload, not an in-place retry", () => {
    // React keeps a failed lazy import and throws it again, so "Try again" could
    // never work here; reloading fetches the current build.
    host = document.getElementById("root") as HTMLElement;
    const container = document.createElement("div");
    host.appendChild(container);
    mountedRoot = createRoot(container);

    function ChunkGone(): React.ReactElement {
      throw new TypeError("Failed to fetch dynamically imported module: /assets/SomePage-1a2b3c.js");
    }

    const originalLocation = Object.getOwnPropertyDescriptor(window, "location");
    let reloads = 0;
    Object.defineProperty(window, "location", { configurable: true, value: { reload: () => (reloads += 1) } });
    try {
      act(() => {
        mountedRoot?.render(
          <MemoryRouter initialEntries={["/lazy"]}>
            <RouteErrorBoundary>
              <ChunkGone />
            </RouteErrorBoundary>
          </MemoryRouter>,
        );
      });
      const buttons = [...container.querySelectorAll("button")].map((button) => button.textContent);
      expect(buttons).toEqual(["Reload page"]);

      const reloadsBeforeClick = reloads;
      act(() => (container.querySelector("button") as HTMLButtonElement).click());
      expect(reloads).toBe(reloadsBeforeClick + 1);
    } finally {
      if (originalLocation) Object.defineProperty(window, "location", originalLocation);
      else delete (window as unknown as { location?: unknown }).location;
    }
  });

  test("clears the error when only the query string or hash changes", () => {
    // Pages such as settings and skill detail keep one path and switch state
    // through the query string, so a link that changes only `?tab=` is still a
    // request for different content and must clear the error.
    host = document.getElementById("root") as HTMLElement;
    const container = document.createElement("div");
    host.appendChild(container);
    mountedRoot = createRoot(container);

    let navigateTo: ((to: string) => void) | null = null;
    function Capture() {
      navigateTo = useNavigate();
      return null;
    }
    function ThrowsOnBrokenTab() {
      const { search, hash } = useLocation();
      if (search === "?tab=broken" || hash === "#broken") throw new Error("tab exploded");
      return <p>a working tab</p>;
    }

    act(() => {
      mountedRoot?.render(
        <MemoryRouter initialEntries={["/settings?tab=broken"]}>
          <Capture />
          <RouteErrorBoundary>
            <Routes>
              <Route path="/settings" element={<ThrowsOnBrokenTab />} />
            </Routes>
          </RouteErrorBoundary>
        </MemoryRouter>,
      );
    });
    expect(container.textContent).toContain("This page didn't load");

    act(() => navigateTo?.("/settings?tab=fine"));
    expect(container.textContent).toContain("a working tab");

    act(() => navigateTo?.("/settings?tab=fine#broken"));
    expect(container.textContent).toContain("This page didn't load");

    act(() => navigateTo?.("/settings?tab=fine#ok"));
    expect(container.textContent).toContain("a working tab");
  });

  test("a pinned tab beside the route recovers on its own identity, not the path", () => {
    // The right half of a split view keeps the same URL while the user swaps
    // which tab is pinned, so keying it on the pathname would strand it on the
    // error screen. It carries `boundaryKey` instead.
    host = document.getElementById("root") as HTMLElement;
    const container = document.createElement("div");
    host.appendChild(container);
    mountedRoot = createRoot(container);

    const render = (tabId: string) =>
      act(() => {
        mountedRoot?.render(
          <MemoryRouter initialEntries={["/broken"]}>
            <RouteErrorBoundary boundaryKey={tabId}>
              {tabId === "tab-a" ? <Boom /> : <p>the other tab</p>}
            </RouteErrorBoundary>
          </MemoryRouter>,
        );
      });

    render("tab-a");
    expect(container.textContent).toContain("This page didn't load");

    render("tab-b");
    expect(container.textContent).toContain("the other tab");
    expect(container.textContent).not.toContain("This page didn't load");
  });

  test("an ordinary navigation does not remount what the boundary wraps", () => {
    // The reported regression, exactly: `/tasks/123` -> `/tasks/456` with no
    // error anywhere. `AgentV2Page` keeps `AgentSessionProvider` mounted across
    // task switches on purpose and remounts only its inner layout, and the shell
    // wraps the outlet in this boundary — so a boundary that recreates its
    // children on navigation reopens that SSE session on every task switch.
    //
    // Deliberately NOT measured across an error: when the boundary catches, it
    // renders the fallback instead of its children, so the subtree is unmounted
    // and remounted however the error is cleared. That is the boundary working.
    host = document.getElementById("root") as HTMLElement;
    const container = document.createElement("div");
    host.appendChild(container);
    mountedRoot = createRoot(container);

    let mounts = 0;
    function CountsItsMounts() {
      useEffect(() => {
        mounts += 1;
      }, []);
      return <p>long-lived child</p>;
    }

    let navigateTo: ((to: string) => void) | null = null;
    function Capture() {
      navigateTo = useNavigate();
      return null;
    }

    act(() => {
      mountedRoot?.render(
        <MemoryRouter initialEntries={["/fine"]}>
          <Capture />
          <RouteErrorBoundary>
            <CountsItsMounts />
            <Routes>
              <Route path="/fine" element={<p>a working page</p>} />
              <Route path="/also-fine" element={<p>another working page</p>} />
            </Routes>
          </RouteErrorBoundary>
        </MemoryRouter>,
      );
    });
    expect(mounts).toBe(1);

    act(() => navigateTo?.("/also-fine"));
    expect(container.textContent).toContain("another working page");

    // One mount across the navigation. With `key={location.pathname}` this is 2,
    // and in the shell that second mount is a reopened SSE session.
    expect(mounts).toBe(1);
  });

  test("renders a healthy page untouched", () => {
    const { container } = mountApp("/fine");
    expect(container.textContent).toContain("a working page");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});

describe("CrashReference", () => {
  test("shows the report reference a user can quote", () => {
    const html = renderToStaticMarkup(<CrashReference reference="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" />);
    expect(html).toContain("share this reference");
    expect(html).toContain("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  });

  test("renders nothing when no report was sent", () => {
    expect(renderToStaticMarkup(<CrashReference reference={null} />)).toBe("");
  });
});
