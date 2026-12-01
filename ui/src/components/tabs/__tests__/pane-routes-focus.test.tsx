import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { type Location, MemoryRouter, type NavigationType, useLocation } from "react-router-dom";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { PaneRoutes } = await import("../pane-router");

const TAB = { id: "a", kind: "chat" as const, path: "/tasks/a", title: "A" };
const PUSH = "PUSH" as NavigationType;
/** Every location object the page rendered with, in order. */
let seen: Location[] = [];

function Page() {
  seen.push(useLocation());
  return null;
}
const ROUTES = [{ path: "*", element: <Page /> }];

let root: Root | null = null;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
});

describe("PaneRoutes focus", () => {
  test("gaining focus keeps the page's location, and later window navigations to the same address still reach it", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { window, document });
    seen = [];
    root = createRoot(document.getElementById("root") as unknown as HTMLElement);
    const draw = (focused: boolean, windowLocation: Location | null) =>
      act(async () =>
        root?.render(
          <MemoryRouter initialEntries={["/tasks/a"]}>
            <PaneRoutes
              routes={ROUTES}
              tab={TAB}
              paneId="pane-1"
              focused={focused}
              windowLocation={windowLocation}
              windowNavigationType={PUSH}
            />
          </MemoryRouter>,
        ),
      );
    const at = (key: string) => ({ pathname: "/tasks/a", search: "", hash: "", state: null, key }) as Location;

    await draw(false, null);
    const own = seen.at(-1);
    const arrived = at("w1");
    await draw(true, arrived);
    // Same address, no state: focusing the pane is not a navigation.
    expect(seen.at(-1)).toBe(own);
    // Re-rendering with that same window location (another focus change, a shell
    // re-render) still is not one.
    await draw(true, arrived);
    expect(seen.at(-1)).toBe(own);
    await draw(true, at("w2"));
    // A real navigation to the same address while focused carries its own key.
    expect(seen.at(-1)?.key).toBe("w2");
  });
});
