import { afterEach, describe, expect, it } from "bun:test";
import {
  attachLazyPreviewAssetBridge,
  lazyPreviewAssetBootstrapScript,
  PREVIEW_LAZY_ASSET_REQUEST,
  PREVIEW_LAZY_CLIENT_READY,
  PREVIEW_LAZY_PARENT_READY,
  PREVIEW_RUNTIME_FETCH_REQUEST,
} from "../agent-preview-lazy-assets";

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
  expect(Object.getOwnPropertyDescriptor(globalThis, "window")).toEqual(originalWindow);
});

describe("attachLazyPreviewAssetBridge", () => {
  it("replays parent readiness when the opaque preview frame reports that it is listening", () => {
    const parentWindow = new EventTarget();
    Object.defineProperty(globalThis, "window", { configurable: true, value: parentWindow });
    const iframe = new EventTarget() as EventTarget & {
      contentWindow: { postMessage: (message: unknown, targetOrigin: string) => void };
    };
    const messages: Array<{ message: unknown; targetOrigin: string }> = [];
    iframe.contentWindow = {
      postMessage(message, targetOrigin) {
        messages.push({ message, targetOrigin });
      },
    };

    const detach = attachLazyPreviewAssetBridge({
      iframe: iframe as unknown as HTMLIFrameElement,
      documentNonce: "preview-nonce",
      assets: new Map(),
    });

    expect(messages).toEqual([{ message: { type: PREVIEW_LAZY_PARENT_READY }, targetOrigin: "*" }]);
    const clientReady = new Event("message");
    Object.defineProperties(clientReady, {
      data: { value: { type: PREVIEW_LAZY_CLIENT_READY } },
      source: { value: iframe.contentWindow },
      ports: { value: [] },
    });
    parentWindow.dispatchEvent(clientReady);
    expect(messages).toEqual([
      { message: { type: PREVIEW_LAZY_PARENT_READY }, targetOrigin: "*" },
      { message: { type: PREVIEW_LAZY_PARENT_READY }, targetOrigin: "*" },
    ]);

    detach();
  });

  it("ignores a readiness acknowledgement from any window other than the mounted preview frame", () => {
    const parentWindow = new EventTarget();
    Object.defineProperty(globalThis, "window", { configurable: true, value: parentWindow });
    const iframe = new EventTarget() as EventTarget & {
      contentWindow: { postMessage: (message: unknown, targetOrigin: string) => void };
    };
    const messages: Array<{ message: unknown; targetOrigin: string }> = [];
    iframe.contentWindow = {
      postMessage(message, targetOrigin) {
        messages.push({ message, targetOrigin });
      },
    };

    const detach = attachLazyPreviewAssetBridge({
      iframe: iframe as unknown as HTMLIFrameElement,
      documentNonce: "preview-nonce",
      assets: new Map(),
    });
    const spoofedReady = new Event("message");
    Object.defineProperties(spoofedReady, {
      data: { value: { type: PREVIEW_LAZY_CLIENT_READY } },
      source: { value: { postMessage() {} } },
      ports: { value: [] },
    });

    parentWindow.dispatchEvent(spoofedReady);

    expect(messages).toEqual([{ message: { type: PREVIEW_LAZY_PARENT_READY }, targetOrigin: "*" }]);
    detach();
  });

  it("closes any port a readiness message transfers instead of leaking one per replay", () => {
    const parentWindow = new EventTarget();
    Object.defineProperty(globalThis, "window", { configurable: true, value: parentWindow });
    const iframe = new EventTarget() as EventTarget & {
      contentWindow: { postMessage: (message: unknown, targetOrigin: string) => void };
    };
    const messages: Array<{ message: unknown; targetOrigin: string }> = [];
    iframe.contentWindow = {
      postMessage(message, targetOrigin) {
        messages.push({ message, targetOrigin });
      },
    };

    const detach = attachLazyPreviewAssetBridge({
      iframe: iframe as unknown as HTMLIFrameElement,
      documentNonce: "preview-nonce",
      assets: new Map(),
    });

    // Readiness carries no reply port, but the mounted document is
    // agent-generated and can transfer one on every replay.
    const closed: boolean[] = [];
    for (let replay = 0; replay < 3; replay += 1) {
      let wasClosed = false;
      const port = {
        close() {
          wasClosed = true;
        },
      };
      const readyWithPort = new Event("message");
      Object.defineProperties(readyWithPort, {
        data: { value: { type: PREVIEW_LAZY_CLIENT_READY } },
        source: { value: iframe.contentWindow },
        ports: { value: [port] },
      });
      parentWindow.dispatchEvent(readyWithPort);
      closed.push(wasClosed);
    }

    expect(closed).toEqual([true, true, true]);
    // Readiness is still replayed for each acknowledgement.
    expect(messages).toHaveLength(4);
    detach();
  });

  function mountRuntimeFetchBridge(fetched: string[]) {
    const parentWindow = new EventTarget();
    Object.defineProperty(globalThis, "window", { configurable: true, value: parentWindow });
    const iframe = new EventTarget() as EventTarget & { contentWindow: { postMessage: () => void } };
    iframe.contentWindow = { postMessage() {} };
    const detach = attachLazyPreviewAssetBridge({
      iframe: iframe as unknown as HTMLIFrameElement,
      documentNonce: "preview-nonce",
      assets: new Map(),
      documentUrl: "https://studio.test/api/agent/sessions/s-1/files/site/index.html",
      hostPageUrl: "https://studio.test/share/agent/s-1/preview?file=site%2Findex.html",
      fetcher: async (input) => {
        fetched.push(String(input));
        return new Response(new Uint8Array([103, 108, 84, 70]), { headers: { "content-type": "model/gltf-binary" } });
      },
    });
    const send = (url: string) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = (event) => {
          channel.port1.close();
          resolve(event.data as Record<string, unknown>);
        };
        const request = new Event("message");
        Object.defineProperties(request, {
          data: { value: { type: PREVIEW_RUNTIME_FETCH_REQUEST, nonce: "preview-nonce", id: "fetch-1", url } },
          source: { value: iframe.contentWindow },
          ports: { value: [channel.port2] },
        });
        parentWindow.dispatchEvent(request);
      });
    return { send, detach };
  }

  it("serves a file the page fetches at runtime from the page's own folder", async () => {
    const fetched: string[] = [];
    const { send, detach } = mountRuntimeFetchBridge(fetched);

    const response = await send("https://studio.test/share/agent/s-1/assets/statue.glb");

    expect(fetched).toEqual(["https://studio.test/api/agent/sessions/s-1/files/site/assets/statue.glb"]);
    expect(response).toMatchObject({ ok: true, id: "fetch-1", contentType: "model/gltf-binary" });
    expect(new Uint8Array(response.buffer as ArrayBuffer)).toEqual(new Uint8Array([103, 108, 84, 70]));
    detach();
  });

  it("refuses a runtime fetch outside the page's session files without fetching anything", async () => {
    const fetched: string[] = [];
    const { send, detach } = mountRuntimeFetchBridge(fetched);

    const response = await send("https://studio.test/api/auth/me");

    expect(fetched).toEqual([]);
    expect(response).toMatchObject({ ok: false, id: "fetch-1" });
    detach();
  });
});

describe("lazyPreviewAssetBootstrapScript", () => {
  it("defers visual assets and inline backgrounds but requests nonvisual audio immediately", () => {
    const listeners = new Map<string, (event: unknown) => void>();
    const posted: unknown[] = [];
    const observed: unknown[] = [];
    let intersectionCallback: ((entries: Array<{ isIntersecting: boolean; target: unknown }>) => void) | undefined;
    const parentWindow = {
      postMessage(message: unknown) {
        posted.push(message);
      },
    };
    const createElement = ({
      tagName,
      lazyAttribute,
      lazyId,
      style,
      parentElement,
      type,
    }: {
      tagName: string;
      lazyAttribute?: string;
      lazyId?: string;
      style?: string;
      parentElement?: unknown;
      type?: string;
    }) => ({
      tagName,
      type,
      parentElement,
      hasAttribute: (name: string) => name === lazyAttribute || (name === "style" && style !== undefined),
      getAttribute: (name: string) => {
        if (name === lazyAttribute) return lazyId ?? null;
        if (name === "style") return style ?? null;
        return null;
      },
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      matches: (selector: string) => selector === "[style]" && style !== undefined,
      querySelectorAll: () => [],
    });
    const image = createElement({
      tagName: "IMG",
      lazyAttribute: "data-somic-preview-lazy-src",
      lazyId: "asset-1",
    });
    const inlineBackground = createElement({ tagName: "DIV", style: "background:url(somic-lazy-asset:asset-2)" });
    const audio = createElement({
      tagName: "AUDIO",
      lazyAttribute: "data-somic-preview-lazy-src",
      lazyId: "asset-3",
    });
    const audioSource = createElement({
      tagName: "SOURCE",
      lazyAttribute: "data-somic-preview-lazy-src",
      lazyId: "asset-4",
      parentElement: audio,
    });
    const svgImage = createElement({
      tagName: "image",
      lazyAttribute: "data-somic-preview-lazy-href",
      lazyId: "asset-5",
    });
    const imageInput = createElement({
      tagName: "INPUT",
      lazyAttribute: "data-somic-preview-lazy-src",
      lazyId: "asset-6",
      type: "image",
    });
    const elements = [image, inlineBackground, audio, audioSource, svgImage, imageInput];
    const descendants = (selector: string) => {
      if (selector === "*") return elements;
      if (selector === "[style]") return [inlineBackground];
      return [];
    };
    const documentElement = {
      getAttribute: () => null,
      setAttribute() {},
      hasAttribute: () => false,
      matches: () => false,
      querySelectorAll: descendants,
    };
    const document = {
      readyState: "complete",
      documentElement,
      body: null,
      querySelector: () => null,
      createElement: () => ({ setAttribute() {}, style: {}, textContent: "" }),
    };
    class FakeIntersectionObserver {
      constructor(callback: typeof intersectionCallback) {
        intersectionCallback = callback;
      }
      observe(target: unknown) {
        observed.push(target);
      }
      unobserve() {}
      disconnect() {}
    }
    class FakeMutationObserver {
      observe() {}
      disconnect() {}
    }
    class FakeMessageChannel {
      port1 = { close() {}, start() {}, onmessage: null };
      port2 = {};
    }

    const execute = new Function(
      "addEventListener",
      "parent",
      "document",
      "IntersectionObserver",
      "MutationObserver",
      "MessageChannel",
      "Element",
      "URL",
      "Blob",
      lazyPreviewAssetBootstrapScript("preview-nonce"),
    );
    execute(
      (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
      parentWindow,
      document,
      FakeIntersectionObserver,
      FakeMutationObserver,
      FakeMessageChannel,
      class FakeElement {},
      URL,
      Blob,
    );

    expect(posted).toEqual([{ type: PREVIEW_LAZY_CLIENT_READY }]);
    listeners.get("message")?.({ source: parentWindow, data: { type: PREVIEW_LAZY_PARENT_READY } });
    expect(observed).toEqual([image, imageInput, svgImage, inlineBackground]);
    expect(posted).toEqual([
      { type: PREVIEW_LAZY_CLIENT_READY },
      { type: PREVIEW_LAZY_ASSET_REQUEST, nonce: "preview-nonce", id: "asset-3" },
      { type: PREVIEW_LAZY_ASSET_REQUEST, nonce: "preview-nonce", id: "asset-4" },
    ]);

    intersectionCallback?.([{ isIntersecting: true, target: image }]);
    expect(posted).toContainEqual({ type: PREVIEW_LAZY_ASSET_REQUEST, nonce: "preview-nonce", id: "asset-1" });
    expect(posted).not.toContainEqual({ type: PREVIEW_LAZY_ASSET_REQUEST, nonce: "preview-nonce", id: "asset-2" });

    intersectionCallback?.([{ isIntersecting: true, target: inlineBackground }]);
    expect(posted).toContainEqual({ type: PREVIEW_LAZY_ASSET_REQUEST, nonce: "preview-nonce", id: "asset-2" });
  });

  it("resolves every stylesheet image by its whole ID and leaves only the failed one unloaded", async () => {
    // Eleven backgrounds in one stylesheet: asset-1 must not rewrite the start
    // of asset-10/asset-11, and one failed request must not cost the others.
    const listeners = new Map<string, (event: unknown) => void>();
    const requests: Array<{ id: string; port: { peer: { onmessage: ((event: unknown) => void) | null } } }> = [];
    const parentWindow = {
      postMessage(message: { type?: string; id?: string }, _origin: string, transfer?: unknown[]) {
        if (message.type === PREVIEW_LAZY_ASSET_REQUEST && message.id)
          requests.push({ id: message.id, port: transfer?.[0] as (typeof requests)[number]["port"] });
      },
    };
    const ids = Array.from({ length: 11 }, (_, index) => `asset-${index + 1}`);
    const style = { textContent: ids.map((id) => `.${id}{background:url("somic-lazy-asset:${id}")}`).join("") };
    let degraded = false;
    const documentElement = {
      getAttribute: () => null,
      setAttribute(name: string) {
        if (name === "data-somic-preview-degraded") degraded = true;
      },
      hasAttribute: () => false,
      matches: () => false,
      querySelectorAll: (selector: string) => (selector === "style" ? [style] : []),
      appendChild() {},
    };
    const document = {
      readyState: "complete",
      documentElement,
      body: null,
      querySelector: () => null,
      createElement: () => ({ setAttribute() {}, style: {}, textContent: "" }),
    };
    class FakeMessageChannel {
      port1 = { close() {}, start() {}, onmessage: null as ((event: unknown) => void) | null };
      port2 = { peer: this.port1 };
    }
    class FakeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    const execute = new Function(
      "addEventListener",
      "parent",
      "document",
      "IntersectionObserver",
      "MutationObserver",
      "MessageChannel",
      "Element",
      "URL",
      "Blob",
      lazyPreviewAssetBootstrapScript("preview-nonce"),
    );
    execute(
      (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
      parentWindow,
      document,
      FakeObserver,
      FakeObserver,
      FakeMessageChannel,
      class FakeElement {},
      { createObjectURL: (blob: Blob) => `blob:${blob.type.split("=")[1]}-url`, revokeObjectURL() {} },
      Blob,
    );
    listeners.get("message")?.({ source: parentWindow, data: { type: PREVIEW_LAZY_PARENT_READY } });

    expect(requests.map((request) => request.id)).toEqual(ids);
    for (const { id, port } of requests) {
      port.peer.onmessage?.({
        data:
          id === "asset-3"
            ? { type: "somic.preview.lazy.asset-response.v1", nonce: "preview-nonce", id, ok: false }
            : {
                type: "somic.preview.lazy.asset-response.v1",
                nonce: "preview-nonce",
                id,
                ok: true,
                buffer: new ArrayBuffer(1),
                contentType: `image/png;id=${id}`,
              },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 0));

    const expected = ids
      .map((id) => `.${id}{background:url("${id === "asset-3" ? "somic-lazy-asset:asset-3" : `blob:${id}-url`}")}`)
      .join("");
    expect(style.textContent).toBe(expected);
    expect(degraded).toBe(true);
  });
});
