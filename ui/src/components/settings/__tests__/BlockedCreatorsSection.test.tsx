import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();

const toastError = spyOn(toast, "error").mockImplementation(() => "");

const { BlockedCreatorsSection } = await import("../BlockedCreatorsSection");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let failDelete = false;
const deletes: string[] = [];
const BLOCKS = [
  { user_id: "u-ada", name: "Ada", created_at: "2026-10-14T10:00:00.000Z" },
  { user_id: "u-private", name: null, created_at: "2026-10-13T10:00:00.000Z" },
];

const originalFetch = globalThis.fetch;
globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if ((init?.method ?? "GET") === "DELETE") {
    deletes.push(url.split("/").pop() ?? "");
    if (failDelete) {
      return new Response(JSON.stringify({ error: "Internal", message: "Service unavailable" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ blocked: false }), { headers: { "Content-Type": "application/json" } });
  }
  expect(url).toEndWith("/user-blocks");
  return new Response(JSON.stringify({ blocks: BLOCKS }), { headers: { "Content-Type": "application/json" } });
}) as unknown as typeof fetch;

function setupDom(): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent ?? window.Event,
  });
  const container = window.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return container as unknown as HTMLElement;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function render(): Promise<HTMLElement> {
  const container = setupDom();
  await act(async () => {
    root?.render(<BlockedCreatorsSection />);
    await flush();
  });
  return container;
}

async function unblockFirst(container: HTMLElement) {
  const button = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === "Unblock");
  await act(async () => {
    (button as HTMLButtonElement).click();
    await flush();
  });
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  deletes.length = 0;
  failDelete = false;
  toastError.mockClear();
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  toastError.mockRestore();
});

describe("BlockedCreatorsSection", () => {
  test("lists blocked creators and keeps a private creator nameless", async () => {
    const container = await render();
    expect(container.textContent).toContain("Blocked creators");
    expect(container.textContent).toContain("Ada");
    expect(container.textContent).toContain("Private creator");
  });

  test("Unblock removes the row and unblocks that creator", async () => {
    const container = await render();
    await unblockFirst(container);
    expect(deletes).toEqual(["u-ada"]);
    expect(container.textContent).not.toContain("Ada");
  });

  test("a refused Unblock puts the row back and shows the server's message", async () => {
    failDelete = true;
    const container = await render();
    await unblockFirst(container);
    expect(container.textContent).toContain("Ada");
    expect(toastError).toHaveBeenCalledTimes(1);
  });
});
