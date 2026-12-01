import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { stashGithubConnectReturnPath } from "@/lib/github-connection-return";
import { installStoragePolyfills } from "@/test-utils/storage-polyfill";
import { useGithubConnectionReturn } from "../use-github-connection-return";

let root: Root | null = null;

function setupDom(): { container: HTMLElement; sessionStorage: Storage } {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const { sessionStorage } = installStoragePolyfills();
  Object.assign(window, { sessionStorage });
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return { container: container as unknown as HTMLElement, sessionStorage };
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
});

function Page({ onReturn }: { onReturn: (path: string) => void }) {
  const location = useLocation();
  // Two instances, the way the Explore GitHub page mounts its own and a composer's.
  useGithubConnectionReturn(() => onReturn(location.pathname));
  useGithubConnectionReturn(() => onReturn(location.pathname));
  return <output data-testid="where">{`${location.pathname}${location.search}`}</output>;
}

async function land(path: string, started: string | null) {
  const { container, sessionStorage } = setupDom();
  if (started) stashGithubConnectReturnPath(started, sessionStorage);
  const answered: string[] = [];
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="*" element={<Page onReturn={(where) => answered.push(where)} />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return { where: container.querySelector("[data-testid='where']")?.textContent ?? "", answered, sessionStorage };
}

describe("useGithubConnectionReturn", () => {
  test("a first connection that ended on the Setup URL goes back to its starting page, answered there", async () => {
    const { where, answered } = await land(
      "/explore/apps/github?github=connected&setup_action=install",
      "/workshop/demo-event",
    );

    expect(where).toBe("/workshop/demo-event");
    // The page that started the connection answers it, and only there.
    expect(answered.length).toBeGreaterThan(0);
    expect(answered.every((path) => path === "/workshop/demo-event")).toBe(true);
  });

  test("a failed connection stays put and forgets the starting page", async () => {
    const { where, answered, sessionStorage } = await land(
      "/explore/apps/github?github=failed",
      "/workshop/demo-event",
    );

    expect(where).toBe("/explore/apps/github");
    expect(answered.every((path) => path === "/explore/apps/github")).toBe(true);
    expect(sessionStorage.getItem("somic.github_connect_return")).toBeNull();
  });

  test("a connection that returned to its starting page is answered in place", async () => {
    const { where, answered } = await land("/workshop/demo-event?github=connected", "/workshop/demo-event");

    expect(where).toBe("/workshop/demo-event");
    expect(answered.every((path) => path === "/workshop/demo-event")).toBe(true);
  });
});
