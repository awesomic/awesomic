import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { toast } from "sonner";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();
const { TrendLikeButton } = await import("../trend-like-button");
const { useAuthStore } = await import("../../../stores/auth-store");
const { useGalleryStore } = await import("../../../stores/gallery-store");
const { consumeShareReturn } = await import("../../../lib/share-return-intent");

type FetchCall = { url: string; method: string };

let root: Root;
let container: HTMLElement;
let calls: FetchCall[];
let respond: (call: FetchCall) => Promise<Response>;
const originalFetch = globalThis.fetch;

function deferredResponse(): { promise: Promise<Response>; resolve: (body: unknown, status?: number) => void } {
  let settle!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => {
    settle = resolve;
  });
  return {
    promise,
    resolve: (body, status = 200) =>
      settle(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })),
  };
}

function LoginProbe() {
  const location = useLocation();
  return <p data-login>{`${location.pathname}${location.search}`}</p>;
}

async function render(props: { liked: boolean }, initialEntry = "/trends?category=apps") {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/signup" element={<LoginProbe />} />
          <Route path="*" element={<TrendLikeButton itemId="item-1" {...props} />} />
        </Routes>
      </MemoryRouter>,
    );
  });
}

const button = () => container.querySelector("button") as HTMLButtonElement;

async function click() {
  await act(async () => button().dispatchEvent(new Event("click", { bubbles: true, cancelable: true })));
}

beforeEach(() => {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document: dom.document,
    window: dom.window,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  calls = [];
  respond = async () => new Response("{}", { status: 500 });
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), method: init?.method ?? "GET" };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  useAuthStore.setState({ user: { id: "viewer-1", email: "viewer@example.com", name: "Viewer" } as never });
  container = dom.document.getElementById("root") as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  globalThis.fetch = originalFetch;
  useAuthStore.setState({ user: null });
});

describe("TrendLikeButton", () => {
  test("is a pressed-state toggle with no visible count", async () => {
    await render({ liked: false });
    expect(button().getAttribute("aria-pressed")).toBe("false");
    expect(button().getAttribute("aria-label")).toBe("Like");
    expect(button().textContent).toBe("");
    expect(button().className).toContain("after:size-11");

    await render({ liked: true });
    expect(button().getAttribute("aria-pressed")).toBe("true");
  });

  test("flips before the request resolves, then adopts the server answer", async () => {
    const pending = deferredResponse();
    respond = () => pending.promise;
    await render({ liked: false });

    await click();
    expect(button().getAttribute("aria-pressed")).toBe("true");
    expect(calls).toEqual([{ url: expect.stringContaining("/trends/item-1/like"), method: "POST" }]);

    await act(async () => pending.resolve({ liked: false }));
    expect(button().getAttribute("aria-pressed")).toBe("false");
    expect(button().textContent).toBe("");
  });

  test("the server's answer reaches every cached gallery list, and a failure leaves them alone", async () => {
    const card = { id: "item-1", title: "One", category: "apps", thumbnailUrl: null, accessType: "free" as const };
    const cached = { ...card, sortOrder: 0, createdAt: "2026-01-01T00:00:00Z", likedByMe: false };
    useGalleryStore.setState({
      items: [cached],
      sections: [{ slug: "apps", label: "Apps", total: 1, items: [cached] }],
      liked: { items: [], total: 0 },
    });
    try {
      respond = async () => new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
      await render({ liked: false });
      await click();
      expect(useGalleryStore.getState().items[0]).toMatchObject({ likedByMe: false });

      respond = async () => new Response(JSON.stringify({ liked: true }), { status: 200 });
      await click();
      const state = useGalleryStore.getState();
      expect(state.items[0]).toMatchObject({ likedByMe: true });
      expect(state.sections?.[0]?.items[0]).toMatchObject({ likedByMe: true });
      expect(state.liked?.items.map((item) => item.id)).toEqual(["item-1"]);
    } finally {
      useGalleryStore.setState({ items: [], sections: null, liked: null });
    }
  });

  test("unlikes with DELETE", async () => {
    respond = async () => new Response(JSON.stringify({ liked: false }), { status: 200 });
    await render({ liked: true });
    await click();
    expect(calls[0]?.method).toBe("DELETE");
    expect(button().getAttribute("aria-pressed")).toBe("false");
  });

  test("reverts and toasts when the request fails", async () => {
    const toastError = spyOn(toast, "error").mockImplementation(() => "toast-id");
    try {
      respond = async () => new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
      await render({ liked: false });
      await click();
      expect(button().getAttribute("aria-pressed")).toBe("false");
      expect(toastError).toHaveBeenCalledTimes(1);
    } finally {
      toastError.mockRestore();
    }
  });

  test("ignores a second click while the first is in flight", async () => {
    const pending = deferredResponse();
    respond = () => pending.promise;
    await render({ liked: false });
    await click();
    await click();
    expect(calls).toHaveLength(1);
    await act(async () => pending.resolve({ liked: true }));
  });

  test("a signed-out visitor goes to sign up and returns to the same Trends view, without a like", async () => {
    useAuthStore.setState({ user: null });
    await render({ liked: false }, "/trends?category=apps&copy=abc");
    await click();

    expect(calls).toEqual([]);
    expect(container.querySelector("[data-login]")?.textContent).toBe("/signup");
    expect(consumeShareReturn()).toBe("/explore?category=apps&type=made");
  });

  test("a signed-out visitor on another page returns to that page", async () => {
    useAuthStore.setState({ user: null });
    await render({ liked: false }, "/trends/item-1");
    await click();
    expect(consumeShareReturn()).toBe("/trends/item-1");
  });
});
