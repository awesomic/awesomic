import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { notifyAppConnectionsChanged, useAppConnections } = await import("../use-personal-apps");

const originalFetch = globalThis.fetch;
let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  globalThis.fetch = originalFetch;
});

function Probe() {
  const { connections } = useAppConnections(true);
  return <p>{connections.length}</p>;
}

// Public-only: this edition has no personal app connections (hosted-surfaces stub), so the hook
// never asks for them: not on mount, on focus, on a tab coming back or on a change event.
describe("useAppConnections (open-source edition)", () => {
  test("never requests the person's app connections", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { document, window, Event: window.Event, IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ connections: [], unfinished: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    root = createRoot(container as unknown as HTMLElement);
    await act(async () => {
      root?.render(<Probe />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      notifyAppConnectionsChanged();
      window.dispatchEvent(new window.Event("focus"));
      document.dispatchEvent(new window.Event("visibilitychange"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(urls).toEqual([]);
    expect(container.textContent).toBe("0");
  });
});
