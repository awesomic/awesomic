import {
  type AgentPreviewAssetFetcher,
  AgentPreviewAssetUnavailableError,
  PREVIEW_LAZY_ASSET_FETCH_TIMEOUT_MS,
  PREVIEW_LAZY_ASSET_MAX_BYTES,
  PREVIEW_LAZY_ASSET_MAX_CONCURRENT_FETCHES,
  PREVIEW_LAZY_ASSET_MAX_TOTAL_BYTES,
  resolvePreviewRuntimeFetchUrl,
  sanitizePreviewRequestUrl,
} from "./agent-preview-resource-policy";

export const PREVIEW_LAZY_CLIENT_READY = "somic.preview.lazy.client-ready.v1";
export const PREVIEW_LAZY_PARENT_READY = "somic.preview.lazy.parent-ready.v1";
export const PREVIEW_LAZY_ASSET_REQUEST = "somic.preview.lazy.asset-request.v1";
export const PREVIEW_LAZY_ASSET_RESPONSE = "somic.preview.lazy.asset-response.v1";
export const PREVIEW_RUNTIME_FETCH_REQUEST = "somic.preview.runtime.fetch-request.v1";
export const PREVIEW_LAZY_ASSET_ATTRIBUTE_PREFIX = "data-somic-preview-lazy-";
export const PREVIEW_LAZY_UNAVAILABLE_MESSAGE = "Preview loaded, some media unavailable";

export interface PreparedAgentPreviewDocument {
  html: string;
  documentNonce: string;
  lazyAssets: ReadonlyMap<string, LazyPreviewAssetDefinition>;
  /** Files URL the document was prepared against; the page's runtime fetches resolve here. */
  documentUrl: string;
  /** The fetched HTML source, before preparation: the bytes the visual editor saves against. */
  source: string;
}

export type LazyPreviewAssetKind = "image" | "media" | "style";

export interface LazyPreviewAssetDefinition {
  url: string;
  kind: LazyPreviewAssetKind;
}

interface AttachLazyPreviewAssetBridgeOptions {
  iframe: HTMLIFrameElement;
  documentNonce: string;
  assets: ReadonlyMap<string, LazyPreviewAssetDefinition>;
  fetchInit?: RequestInit;
  fetcher?: AgentPreviewAssetFetcher;
  /** Files URL of the mounted document; without it runtime fetches are refused. */
  documentUrl?: string;
  /** URL the srcDoc frame resolves relative references against: the host page. */
  hostPageUrl?: string;
}

interface LazyAssetRequestMessage {
  type: typeof PREVIEW_LAZY_ASSET_REQUEST;
  id: string;
  nonce: string;
}

interface RuntimeFetchRequestMessage {
  type: typeof PREVIEW_RUNTIME_FETCH_REQUEST;
  id: string;
  nonce: string;
  url: string;
}

class LazyPreviewFetchQueue {
  private active = 0;
  private totalBytes = 0;
  private readonly waiters: Array<{ resolve: () => void; reject: (error: unknown) => void; abort: () => void }> = [];

  async run<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    if (this.active >= PREVIEW_LAZY_ASSET_MAX_CONCURRENT_FETCHES) {
      await new Promise<void>((resolve, reject) => {
        const abort = (): void => {
          const index = this.waiters.findIndex((waiter) => waiter.abort === abort);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new AgentPreviewAssetUnavailableError("network"));
        };
        signal.addEventListener("abort", abort, { once: true });
        this.waiters.push({
          resolve: () => {
            signal.removeEventListener("abort", abort);
            resolve();
          },
          reject,
          abort,
        });
      });
    }
    if (signal.aborted) throw new AgentPreviewAssetUnavailableError("network");
    this.active += 1;
    try {
      return await work();
    } finally {
      this.active -= 1;
      this.waiters.shift()?.resolve();
    }
  }

  consume(bytes: number): void {
    if (this.totalBytes + bytes > PREVIEW_LAZY_ASSET_MAX_TOTAL_BYTES) {
      throw new AgentPreviewAssetUnavailableError("oversized");
    }
    this.totalBytes += bytes;
  }
}

/**
 * Connects one opaque preview iframe to its parent-owned, allowlisted asset
 * manifest. Markup assets are requested by opaque ID. A runtime `fetch` from the
 * page's own script sends the URL the frame resolved, which the parent maps onto
 * the document's own session files (`resolvePreviewRuntimeFetchUrl`) before it
 * fetches with the viewer's access. Authenticated URLs and credentials never
 * cross the postMessage boundary; only the fetched bytes go back.
 */
export function attachLazyPreviewAssetBridge({
  iframe,
  documentNonce,
  assets,
  fetchInit,
  fetcher = (input, init) => globalThis.fetch(input, init),
  documentUrl,
  hostPageUrl = globalThis.document?.baseURI,
}: AttachLazyPreviewAssetBridgeOptions): () => void {
  const lifetime = new AbortController();
  const queue = new LazyPreviewFetchQueue();
  const requested = new Set<string>();

  const postReady = (): void => {
    // Opaque srcDoc frames have no serializable target origin. This message is
    // only a public readiness signal; asset bytes use a per-request MessagePort.
    // nosemgrep: javascript.browser.security.wildcard-postmessage-configuration.wildcard-postmessage-configuration
    iframe.contentWindow?.postMessage({ type: PREVIEW_LAZY_PARENT_READY }, "*");
  };

  const reply = (
    source: MessageEventSource | null,
    replyPort: MessagePort,
    id: string,
    url: string | null,
    isAllowedMime: (contentType: string) => boolean,
  ): void => {
    const request = url
      ? queue.run(() => fetchLazyAsset(url, isAllowedMime, fetchInit, fetcher, lifetime.signal, queue), lifetime.signal)
      : Promise.reject(new AgentPreviewAssetUnavailableError("malformed_or_unsafe"));
    void request.then(
      ({ bytes, contentType }) => {
        if (lifetime.signal.aborted || source !== iframe.contentWindow) {
          replyPort.close();
          return;
        }
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        replyPort.postMessage(
          { type: PREVIEW_LAZY_ASSET_RESPONSE, nonce: documentNonce, id, ok: true, contentType, buffer },
          [buffer],
        );
        replyPort.close();
      },
      () => {
        if (!lifetime.signal.aborted && source === iframe.contentWindow) {
          replyPort.postMessage({ type: PREVIEW_LAZY_ASSET_RESPONSE, nonce: documentNonce, id, ok: false });
        }
        replyPort.close();
      },
    );
  };

  const onMessage = (event: MessageEvent): void => {
    if (event.source !== iframe.contentWindow) return;
    // The opaque srcDoc bootstrap may begin listening after the first parent
    // readiness post. Its acknowledgement is intentionally non-secret; replay
    // the readiness signal so asset requests cannot be stranded by that race.
    if (isLazyPreviewClientReady(event.data)) {
      // Readiness is a bare control signal and never carries a reply port. The
      // mounted document is agent-generated, so a malformed one can repeat this
      // message with a freshly transferred port each time; close whatever it
      // transferred instead of leaking an entangled port per replay.
      for (const port of event.ports ?? []) port.close();
      postReady();
      return;
    }
    const replyPort = event.ports?.[0];
    if (!replyPort) return;
    if (isRuntimeFetchRequest(event.data) && event.data.nonce === documentNonce) {
      // The bytes stay inside the opaque frame, so any file type the viewer can
      // read is served; the URL itself is confined to the document's session files.
      const url =
        documentUrl && hostPageUrl ? resolvePreviewRuntimeFetchUrl(event.data.url, hostPageUrl, documentUrl) : null;
      reply(event.source, replyPort, event.data.id, url, () => true);
      return;
    }
    if (!isLazyAssetRequest(event.data) || event.data.nonce !== documentNonce) {
      replyPort.close();
      return;
    }
    const asset = assets.get(event.data.id);
    if (!asset || requested.has(event.data.id)) {
      replyPort.close();
      return;
    }
    requested.add(event.data.id);
    reply(event.source, replyPort, event.data.id, asset.url, (contentType) =>
      isAllowedLazyAssetMime(asset.kind, contentType),
    );
  };

  window.addEventListener("message", onMessage);
  iframe.addEventListener("load", postReady);
  postReady();
  return () => {
    lifetime.abort();
    iframe.removeEventListener("load", postReady);
    window.removeEventListener("message", onMessage);
  };
}

function isLazyPreviewClientReady(value: unknown): boolean {
  return Boolean(
    value && typeof value === "object" && (value as Record<string, unknown>).type === PREVIEW_LAZY_CLIENT_READY,
  );
}

function isRuntimeFetchRequest(value: unknown): value is RuntimeFetchRequestMessage {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.type === PREVIEW_RUNTIME_FETCH_REQUEST &&
    typeof candidate.id === "string" &&
    typeof candidate.nonce === "string" &&
    typeof candidate.url === "string"
  );
}

function isLazyAssetRequest(value: unknown): value is LazyAssetRequestMessage {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.type === PREVIEW_LAZY_ASSET_REQUEST &&
    typeof candidate.id === "string" &&
    typeof candidate.nonce === "string"
  );
}

async function fetchLazyAsset(
  url: string,
  isAllowedMime: (contentType: string) => boolean,
  fetchInit: RequestInit | undefined,
  fetcher: AgentPreviewAssetFetcher,
  lifetimeSignal: AbortSignal,
  queue: LazyPreviewFetchQueue,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const requestUrl = sanitizePreviewRequestUrl(url, url);
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  fetchInit?.signal?.addEventListener("abort", abort, { once: true });
  lifetimeSignal.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(abort, PREVIEW_LAZY_ASSET_FETCH_TIMEOUT_MS);
  try {
    const response = await fetcher(requestUrl, { ...fetchInit, signal: controller.signal });
    if (!response.ok) throw new AgentPreviewAssetUnavailableError(response.status === 404 ? "not_found" : "network");
    const declaredBytes = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredBytes) && declaredBytes > PREVIEW_LAZY_ASSET_MAX_BYTES) {
      throw new AgentPreviewAssetUnavailableError("oversized");
    }
    const contentType = (response.headers.get("content-type") ?? "application/octet-stream")
      .split(";", 1)[0]
      ?.trim()
      .toLowerCase();
    if (!contentType || !isAllowedMime(contentType)) {
      throw new AgentPreviewAssetUnavailableError("unsupported_dependency");
    }
    const bytes = await readLazyAssetBytes(response, queue, controller.signal);
    if (bytes.byteLength === 0) throw new AgentPreviewAssetUnavailableError("network");
    return { bytes, contentType };
  } catch (error) {
    controller.abort();
    if (error instanceof AgentPreviewAssetUnavailableError) throw error;
    throw new AgentPreviewAssetUnavailableError(controller.signal.aborted ? "timeout" : "network");
  } finally {
    clearTimeout(timeout);
    fetchInit?.signal?.removeEventListener("abort", abort);
    lifetimeSignal.removeEventListener("abort", abort);
  }
}

function isAllowedLazyAssetMime(kind: LazyPreviewAssetKind, contentType: string): boolean {
  if (kind === "image") return contentType.startsWith("image/");
  if (kind === "media")
    return contentType.startsWith("video/") || contentType.startsWith("audio/") || contentType === "text/vtt";
  return (
    contentType.startsWith("image/") ||
    contentType.startsWith("font/") ||
    contentType === "application/font-woff" ||
    contentType === "application/font-woff2" ||
    contentType === "application/vnd.ms-fontobject"
  );
}

async function readLazyAssetBytes(
  response: Response,
  queue: LazyPreviewFetchQueue,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      if (signal.aborted) throw new AgentPreviewAssetUnavailableError("timeout");
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PREVIEW_LAZY_ASSET_MAX_BYTES) throw new AgentPreviewAssetUnavailableError("oversized");
      queue.consume(value.byteLength);
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Script inserted only into Studio-prepared srcDoc documents. */
export function lazyPreviewAssetBootstrapScript(documentNonce: string): string {
  return `(() => {
    const CLIENT_READY = ${JSON.stringify(PREVIEW_LAZY_CLIENT_READY)};
    const PARENT_READY = ${JSON.stringify(PREVIEW_LAZY_PARENT_READY)};
    const REQUEST = ${JSON.stringify(PREVIEW_LAZY_ASSET_REQUEST)};
    const RESPONSE = ${JSON.stringify(PREVIEW_LAZY_ASSET_RESPONSE)};
    const FETCH_REQUEST = ${JSON.stringify(PREVIEW_RUNTIME_FETCH_REQUEST)};
    const UNAVAILABLE = ${JSON.stringify(PREVIEW_LAZY_UNAVAILABLE_MESSAGE)};
    const NONCE = ${JSON.stringify(documentNonce)};
    const pending = new Map();
    const objectUrls = [];
    const viewportJobs = new WeakMap();
    let parentReady = false;
    let started = false;
    let mutationObserver = null;
    const viewportObserver = typeof IntersectionObserver === "function"
      ? new IntersectionObserver((entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const jobs = viewportJobs.get(entry.target) || [];
            viewportJobs.delete(entry.target);
            viewportObserver.unobserve(entry.target);
            for (const job of jobs) job();
          }
        }, { rootMargin: "600px 0px" })
      : null;
    let announceParentReady;
    const parentReadySignal = new Promise((resolve) => { announceParentReady = resolve; });
    let fetchSequence = 0;
    function exchange(id, message) {
      const existing = pending.get(id);
      if (existing) return existing.promise;
      const channel = new MessageChannel();
      let resolve;
      let reject;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      pending.set(id, { promise, resolve, reject, port: channel.port1 });
      channel.port1.onmessage = (event) => {
        if (!event.data || typeof event.data !== "object") return;
        if (event.data.type !== RESPONSE || event.data.nonce !== NONCE || event.data.id !== id) return;
        const waiter = pending.get(id);
        if (!waiter) return;
        waiter.port.close();
        if (!event.data.ok || !(event.data.buffer instanceof ArrayBuffer)) {
          waiter.reject(new Error("asset unavailable"));
          pending.delete(id);
          return;
        }
        waiter.resolve({ buffer: event.data.buffer, contentType: event.data.contentType || "application/octet-stream" });
      };
      channel.port1.start();
      parent.postMessage(message, "*", [channel.port2]);
      return promise;
    }
    const objectUrlsById = new Map();
    function request(id) {
      const existing = objectUrlsById.get(id);
      if (existing) return existing;
      const loaded = exchange(id, { type: REQUEST, nonce: NONCE, id }).then(({ buffer, contentType }) => {
        const url = URL.createObjectURL(new Blob([buffer], { type: contentType }));
        objectUrls.push(url);
        return url;
      });
      objectUrlsById.set(id, loaded);
      return loaded;
    }
    // The frame has no base of its own, so a page's relative fetch resolves
    // against the Studio host page and would hit Studio, not the project. Hand
    // every GET aimed at the host origin to the parent, which maps it onto the
    // page's own files; anything else (CDNs, data:, blob:) keeps native fetch.
    const nativeFetch = typeof fetch === "function" ? fetch.bind(globalThis) : null;
    const hostBase = document.baseURI;
    function hostOriginGet(input, init) {
      try {
        const method = String((init && init.method) || (input instanceof Request ? input.method : "GET")).toUpperCase();
        if (method !== "GET") return null;
        const url = new URL(input instanceof Request ? input.url : String(input), hostBase);
        return url.origin === new URL(hostBase).origin ? url.href : null;
      } catch {
        return null;
      }
    }
    if (nativeFetch) {
      globalThis.fetch = function (input, init) {
        const url = hostOriginGet(input, init);
        if (!url) return nativeFetch(input, init);
        const id = "fetch-" + (fetchSequence += 1);
        return parentReadySignal
          .then(() => exchange(id, { type: FETCH_REQUEST, nonce: NONCE, id, url }))
          .then(
            ({ buffer, contentType }) => {
              pending.delete(id);
              return new Response(buffer, { status: 200, headers: { "content-type": contentType } });
            },
            () => {
              showUnavailable();
              throw new TypeError("Failed to fetch");
            },
          );
      };
    }
    function showUnavailable() {
      document.documentElement.setAttribute("data-somic-preview-degraded", "true");
      if (document.querySelector("[data-somic-preview-media-status]")) return;
      const status = document.createElement("div");
      status.setAttribute("role", "status");
      status.setAttribute("data-somic-preview-media-status", "");
      status.textContent = UNAVAILABLE;
      status.style.cssText = "position:fixed;left:12px;bottom:12px;z-index:2147483647;padding:8px 10px;border-radius:8px;background:rgba(17,24,39,.92);color:white;font:12px/1.4 system-ui,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.22)";
      (document.body || document.documentElement).appendChild(status);
    }
    function viewportTarget(element) {
      const tagName = String(element.tagName || "").toUpperCase();
      if (tagName === "SOURCE" || tagName === "TRACK") {
        const parent = element.parentElement;
        return String(parent?.tagName || "").toUpperCase() === "AUDIO" ? null : parent;
      }
      // Audio may be autoplayed or controlled programmatically without rendering
      // controls, so it cannot safely wait for a viewport intersection.
      if (tagName === "AUDIO") return null;
      if (tagName === "INPUT") return String(element.type || "").toLowerCase() === "image" ? element : null;
      return ["IMG", "VIDEO", "IMAGE", "FEIMAGE"].includes(tagName) ? element : null;
    }
    function whenTargetNearViewport(target, job) {
      if (!viewportObserver || !target) {
        job();
        return;
      }
      const jobs = viewportJobs.get(target);
      if (jobs) {
        jobs.push(job);
        return;
      }
      viewportJobs.set(target, [job]);
      viewportObserver.observe(target);
    }
    function whenNearViewport(element, job) {
      whenTargetNearViewport(viewportTarget(element), job);
    }
    function applyOne(element, attribute, id) {
      whenNearViewport(element, () => {
        request(id).then((url) => {
          element.addEventListener("error", showUnavailable, { once: true });
          element.setAttribute(attribute, url);
          element.removeAttribute(${JSON.stringify(PREVIEW_LAZY_ASSET_ATTRIBUTE_PREFIX)} + attribute);
          if (element.tagName === "SOURCE") element.parentElement?.load?.();
        }, showUnavailable);
      });
    }
    function applyCss(element, read, write) {
      const value = read();
      const ids = [...new Set(Array.from(value.matchAll(/somic-lazy-asset:(asset-[0-9]+)/g), (match) => match[1]))];
      if (!ids.length) return;
      // Whole tokens are replaced in one pass, so asset-1 never rewrites the
      // start of asset-10. A failed asset keeps its own placeholder, a scheme
      // the frame's policy never loads, while every other asset still resolves.
      Promise.allSettled(ids.map((id) => request(id))).then((results) => {
        const urls = new Map();
        ids.forEach((id, index) => {
          const result = results[index];
          if (result.status === "fulfilled") urls.set(id, result.value);
        });
        if (results.some((result) => result.status === "rejected")) showUnavailable();
        write(value.replace(/somic-lazy-asset:(asset-[0-9]+)/g, (match, id) => urls.get(id) || match));
      });
    }
    function processRoot(root) {
      for (const attribute of ["src", "poster", "href", "xlink:href"]) {
        const marker = ${JSON.stringify(PREVIEW_LAZY_ASSET_ATTRIBUTE_PREFIX)} + attribute;
        const elements = [...(root.hasAttribute?.(marker) ? [root] : []), ...root.querySelectorAll("*")]
          .filter((element) => element.hasAttribute(marker));
        for (const element of elements) {
          const id = element.getAttribute(marker);
          if (id) applyOne(element, attribute, id);
        }
      }
      const srcsetSelector = "[data-somic-preview-lazy-srcset]";
      const srcsetElements = [...(root.matches?.(srcsetSelector) ? [root] : []), ...root.querySelectorAll(srcsetSelector)];
      for (const element of srcsetElements) {
        let candidates = [];
        try { candidates = JSON.parse(element.getAttribute("data-somic-preview-lazy-srcset") || "[]"); } catch {}
        whenNearViewport(element, () => {
          Promise.all(candidates.map((item) => {
            const loaded = item.id ? request(item.id) : Promise.resolve(item.reference);
            return loaded.then((url) => item.descriptor ? url + " " + item.descriptor : url);
          }))
            .then((values) => {
              element.setAttribute("srcset", values.join(", "));
              element.removeAttribute("data-somic-preview-lazy-srcset");
            }, showUnavailable);
        });
      }
      const styles = [...(root.matches?.("style") ? [root] : []), ...root.querySelectorAll("style")];
      // Stylesheet-level dependencies can belong to @font-face, pseudo-elements,
      // or viewport backgrounds without a reliable DOM owner, so keep them eager.
      for (const style of styles) applyCss(style, () => style.textContent || "", (value) => { style.textContent = value; });
      const inlineStyles = [...(root.matches?.("[style]") ? [root] : []), ...root.querySelectorAll("[style]")];
      for (const element of inlineStyles) {
        whenTargetNearViewport(element, () => applyCss(element, () => element.getAttribute("style") || "", (value) => element.setAttribute("style", value)));
      }
    }
    function start() {
      if (started || !parentReady || document.readyState === "loading") return;
      started = true;
      if (document.documentElement.getAttribute("data-somic-preview-degraded") === "true") showUnavailable();
      processRoot(document.documentElement);
      mutationObserver = new MutationObserver((records) => {
        for (const record of records) for (const node of record.addedNodes) if (node instanceof Element) processRoot(node);
      });
      mutationObserver.observe(document.documentElement, { childList: true, subtree: true });
    }
    addEventListener("message", (event) => {
      if (event.source !== parent || !event.data || typeof event.data !== "object") return;
      if (event.data.type === PARENT_READY) { parentReady = true; announceParentReady(); start(); return; }
    });
    addEventListener("DOMContentLoaded", start, { once: true });
    addEventListener("unload", () => {
      mutationObserver?.disconnect();
      viewportObserver?.disconnect();
      for (const url of objectUrls) URL.revokeObjectURL(url);
    });
    parent.postMessage({ type: CLIENT_READY }, "*");
  })();`;
}
