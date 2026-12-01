import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

/**
 * Shared bits for the browser component tests: a linkedom document to render
 * into, and a `fetch` stand-in that records every API call. Both restore what
 * they replaced, because Bun runs every test file in one process.
 */

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DOM_GLOBALS = ["document", "window", "navigator", "Node", "Element", "HTMLElement", "SVGElement"] as const;

export interface MountedDom {
  document: Document;
  render: (node: ReactNode) => Promise<void>;
  unmount: () => Promise<void>;
}

export function mountDom(): MountedDom {
  const saved = new Map(DOM_GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(window, {
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  });
  Object.assign(globalThis, {
    document,
    window,
    navigator: window.navigator,
    Node: window.Node,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
  });
  const container = document.getElementById("root") as unknown as HTMLElement;
  let root: Root | null = createRoot(container);
  return {
    document: document as unknown as Document,
    render: async (node) => {
      await act(async () => {
        root?.render(node);
        await Promise.resolve();
      });
    },
    unmount: async () => {
      if (root) await act(async () => root?.unmount());
      root = null;
      for (const key of DOM_GLOBALS) {
        const descriptor = saved.get(key);
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

export interface ApiCall {
  method: string;
  path: string;
  body: unknown;
}

export interface FetchStub {
  calls: ApiCall[];
  restore: () => void;
}

/** Answers every API request with `answer(call)` (or what it resolves to): a JSON body, or `{ status, body }` for an error. */
export function stubFetch(answer: (call: ApiCall) => unknown): FetchStub {
  const original = globalThis.fetch;
  const calls: ApiCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const call: ApiCall = {
      method: (init?.method ?? "GET").toUpperCase(),
      path: url.pathname.replace(/^\/api/, ""),
      body: typeof init?.body === "string" && init.body ? JSON.parse(init.body) : null,
    };
    calls.push(call);
    const result = (await answer(call)) as { status?: unknown; body?: unknown } | null;
    const failed = result !== null && typeof result === "object" && typeof result.status === "number";
    return new Response(JSON.stringify(failed ? result.body : result), {
      status: failed ? (result.status as number) : 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

/** Lets pending promise chains (fetch → schema → store) settle inside `act`. */
export async function settle(rounds = 20): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

export function wireTab(tabId: string, url = "https://example.com/", title = "Example Domain") {
  return {
    tab_id: tabId,
    url,
    title,
    favicon_url: null,
    loading: false,
    can_go_back: false,
    can_go_forward: false,
    agent_active_at: null,
    user_control_until: null,
  };
}
