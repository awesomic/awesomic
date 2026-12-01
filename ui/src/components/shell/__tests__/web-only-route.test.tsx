import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { HOME_PATH } from "@/lib/new-task-draft";
import { WebOnlyRoute } from "../web-only-route";

function installWindow(): void {
  const { window: testWindow } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window: testWindow,
    document: testWindow.document,
    HTMLElement: testWindow.HTMLElement,
    Element: testWindow.Element,
    Node: testWindow.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
}

function enableNativeShell(): void {
  Object.assign(window, { __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] } });
}

function renderAt(path: string): string {
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  const root = createRoot(container);
  act(() =>
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path={HOME_PATH} element={<p>home</p>} />
          {["/settings/billing", "/referrals", "/download", "/pricing"].map((routePath) => (
            <Route
              key={routePath}
              path={routePath}
              element={
                <WebOnlyRoute>
                  <p>web page {routePath}</p>
                </WebOnlyRoute>
              }
            />
          ))}
        </Routes>
      </MemoryRouter>,
    ),
  );
  const text = container.textContent ?? "";
  act(() => root.unmount());
  return text;
}

const WEB_ONLY_PATHS = ["/settings/billing", "/referrals", "/download", "/pricing"];

beforeEach(installWindow);
afterEach(() => {
  // linkedom's window falls through to globalThis, so clear the handshake on both.
  Reflect.deleteProperty(window, "__AWESOMIC_SHELL__");
  Reflect.deleteProperty(globalThis, "__AWESOMIC_SHELL__");
});

describe("WebOnlyRoute", () => {
  test("the browser keeps every web-only page", () => {
    for (const path of WEB_ONLY_PATHS) expect(renderAt(path)).toBe(`web page ${path}`);
  });

  test("the iOS shell lands on home instead of billing, referrals, download, or pricing", () => {
    enableNativeShell();
    for (const path of WEB_ONLY_PATHS) expect(renderAt(path)).toBe("home");
  });
});
