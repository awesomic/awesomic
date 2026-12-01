import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { PREVIEW_OPEN_LINK_MESSAGE_TYPE, PREVIEW_OPEN_URL_MESSAGE_TYPE } from "../../lib/preview-link-relay";
import type { ProjectLinkRef } from "../../lib/project-html-asset-ref";

import { offerExternalUrl, PREVIEW_LINK_RELAY_COOLDOWN_MS, usePreviewLinkRelay } from "../use-preview-link-relay";

const { window } = parseHTML("<!doctype html><html><body><textarea></textarea><iframe></iframe></body></html>");
const activation = { isActive: true };
let activeElement: unknown = null;
Object.defineProperty(window.document, "activeElement", { get: () => activeElement, configurable: true });
Object.defineProperty(window, "location", {
  value: { href: "https://studio.example.com/tasks/1" },
  configurable: true,
});
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: { userActivation: activation },
  IS_REACT_ACT_ENVIRONMENT: true,
});

async function mountRelay() {
  const frameWindow = {};
  const frame = Object.assign(window.document.querySelector("iframe") as object, { contentWindow: frameWindow });
  const iframeRef = createRef<HTMLIFrameElement>();
  (iframeRef as { current: unknown }).current = frame;
  const opened: ProjectLinkRef[] = [];
  const webOpened: string[] = [];
  function Harness() {
    usePreviewLinkRelay(
      iframeRef,
      "site/pricing/index.html",
      (target) => opened.push(target),
      (url) => webOpened.push(url),
    );
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Harness />));
  const relay = (data: unknown, source: unknown = frameWindow) =>
    window.dispatchEvent(Object.assign(new window.Event("message"), { source, data }));
  return { frame, opened, webOpened, relay, unmount: () => act(async () => root.unmount()) };
}

test("follows one link its focused frame relays during a gesture, re-resolved against the page", async () => {
  const { frame, opened, webOpened, relay, unmount } = await mountRelay();
  activation.isActive = true;
  activeElement = frame;
  relay({ type: PREVIEW_OPEN_LINK_MESSAGE_TYPE, ref: "../about.html#team" });
  expect(opened).toEqual([{ path: "site/about.html", folder: false }]);
  // A second relay inside the same gesture window is the page's own script, not a second click.
  relay({ type: PREVIEW_OPEN_URL_MESSAGE_TYPE, url: "https://example.com/" });
  expect(webOpened).toEqual([]);
  await unmount();
});

test("opens a web address outside the app, and never the app's own pages", async () => {
  const { frame, webOpened, relay, unmount } = await mountRelay();
  activation.isActive = true;
  activeElement = frame;
  relay({ type: PREVIEW_OPEN_URL_MESSAGE_TYPE, url: "https://studio.example.com/connect/consent" });
  relay({ type: PREVIEW_OPEN_URL_MESSAGE_TYPE, url: "https://example.com/" });
  expect(webOpened).toEqual(["https://example.com/"]);
  await unmount();
});

test("ignores relays while the person is typing elsewhere, without a gesture, from another frame, or escaping", async () => {
  const { frame, opened, webOpened, relay, unmount } = await mountRelay();
  activation.isActive = true;
  activeElement = window.document.querySelector("textarea");
  relay({ type: PREVIEW_OPEN_URL_MESSAGE_TYPE, url: "https://example.com/while-typing" });
  activeElement = frame;
  activation.isActive = false;
  relay({ type: PREVIEW_OPEN_LINK_MESSAGE_TYPE, ref: "plans.html" });
  activation.isActive = true;
  relay({ type: PREVIEW_OPEN_LINK_MESSAGE_TYPE, ref: "plans.html" }, {});
  relay({ type: PREVIEW_OPEN_LINK_MESSAGE_TYPE, ref: "../../../outside.html" });
  relay({ type: PREVIEW_OPEN_URL_MESSAGE_TYPE, url: "javascript:alert(1)" });
  expect(opened).toEqual([]);
  expect(webOpened).toEqual([]);
  await unmount();
});

test("the gesture window reopens after the cooldown", async () => {
  const { frame, opened, relay, unmount } = await mountRelay();
  activation.isActive = true;
  activeElement = frame;
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    relay({ type: PREVIEW_OPEN_LINK_MESSAGE_TYPE, ref: "a.html" });
    now += PREVIEW_LINK_RELAY_COOLDOWN_MS - 1;
    relay({ type: PREVIEW_OPEN_LINK_MESSAGE_TYPE, ref: "b.html" });
    now += 1;
    relay({ type: PREVIEW_OPEN_LINK_MESSAGE_TYPE, ref: "c.html" });
  } finally {
    Date.now = realNow;
  }
  expect(opened.map((target) => target.path)).toEqual(["site/pricing/a.html", "site/pricing/c.html"]);
  await unmount();
});

test("a web address a page relays is offered for the person to open, and the first offer stays until it goes away", () => {
  const offers: Array<{ message: string; description?: unknown; label?: string; onDismiss?: () => void }> = [];
  const notify = ((message: string, options: { description?: unknown; action?: unknown; onDismiss?: () => void }) => {
    offers.push({
      message,
      description: options.description,
      label: (options.action as { label?: string } | undefined)?.label,
      ...(options.onDismiss ? { onDismiss: options.onDismiss } : {}),
    });
    return 0;
  }) as unknown as Parameters<typeof offerExternalUrl>[1];
  offerExternalUrl("https://example.com/pricing", notify);
  // A page asking again while the first offer is on screen cannot swap the address under the cursor.
  offerExternalUrl("https://evil.example/login", notify);
  expect(offers.map((offer) => [offer.message, offer.description, offer.label])).toEqual([
    ["This preview wants to open example.com", "https://example.com/pricing", "Open"],
  ]);
  offers[0]?.onDismiss?.();
  offerExternalUrl(`https://example.com/${"a".repeat(300)}`, notify);
  expect(offers).toHaveLength(2);
  expect(String(offers[1]?.description).length).toBe(121);
  offers[1]?.onDismiss?.();
});
