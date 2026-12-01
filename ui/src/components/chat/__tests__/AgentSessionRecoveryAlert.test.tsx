import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { AgentSessionRecoveryAlert } from "../AgentSessionRecoveryAlert";

const DOM_GLOBAL_KEYS = ["document", "window", "HTMLElement", "DocumentFragment", "Event", "IS_REACT_ACT_ENVIRONMENT"];
const originalDomGlobals = new Map(
  DOM_GLOBAL_KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const),
);
let mountedRoot: Root | null = null;

function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const ConstructibleDocumentFragment = function DocumentFragment(): DocumentFragment {
    return globalThis.document.createDocumentFragment();
  };
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    DocumentFragment: ConstructibleDocumentFragment,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing test root");
  const root = createRoot(container);
  mountedRoot = root;
  return { root, container };
}

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  for (const key of DOM_GLOBAL_KEYS) {
    const descriptor = originalDomGlobals.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

describe("AgentSessionRecoveryAlert", () => {
  test("explains an expired sign-in without claiming the tab was backgrounded", () => {
    const html = renderToString(<AgentSessionRecoveryAlert failure="auth_expired" />);

    expect(html).toContain('role="alert"');
    expect(html).toContain("Your sign-in expired, so this chat stopped receiving updates.");
    // The production case is a tab that never left the foreground.
    expect(html).not.toContain("in the background");
    // There is no session refresh path, so signing in again is the only cure.
    expect(html).toContain('href="/login"');
    expect(html).toContain("Sign in again");
  });

  test("renders an honest ended-chat message and stays absent without a failure", () => {
    const html = renderToString(<AgentSessionRecoveryAlert failure="chat_ended" />);
    expect(html).toContain("This chat is no longer available");
    expect(html).not.toContain("in the background");
    expect(renderToString(<AgentSessionRecoveryAlert failure={null} />)).toBe("");
  });

  test("tells the user the retries stopped and offers a way back", () => {
    const html = renderToString(<AgentSessionRecoveryAlert failure="connection_lost" />);
    expect(html).toContain("Awesomic lost its connection to this chat and stopped retrying.");
    expect(html).toContain("Reload");
  });

  test("gives a dead stream something to click instead of text alone", async () => {
    const { root, container } = setupDom();
    let reloads = 0;

    await act(async () => {
      root.render(<AgentSessionRecoveryAlert failure="connection_lost" onReload={() => (reloads += 1)} />);
    });

    const button = container.querySelector("button");
    if (!button) throw new Error("missing recovery action button");
    expect(button.textContent).toBe("Reload");

    await act(async () => {
      button.dispatchEvent(new Event("click", { bubbles: true }));
    });

    expect(reloads).toBe(1);
  });
});
