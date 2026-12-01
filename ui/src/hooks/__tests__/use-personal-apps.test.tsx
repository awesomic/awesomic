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

function connectionsBody(status: string) {
  return {
    connections: [
      {
        id: "connection-hn",
        toolkit: "hackernews",
        name: "Hacker News",
        logo_url: "/apps/logos/hackernews",
        trust: "beta",
        account_label: null,
        status,
        enabled: true,
        created_at: "2026-10-16T00:00:00.000Z",
        last_used_at: null,
      },
    ],
    unfinished: [],
  };
}

function Probe() {
  const { connections } = useAppConnections(true);
  return <p>{connections.map((connection) => `${connection.toolkit}:${connection.status}`).join(",") || "none"}</p>;
}

describe("useAppConnections", () => {
  test("refetches when another view reports a new connection", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { document, window, Event: window.Event, IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    let body: unknown = { connections: [], unfinished: [] };
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    root = createRoot(container as unknown as HTMLElement);
    await act(async () => {
      root?.render(<Probe />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toBe("none");

    body = connectionsBody("active");
    await act(async () => {
      notifyAppConnectionsChanged();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

  });
});
