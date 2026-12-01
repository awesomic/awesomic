import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ConnectedItem } from "@/api/connected";

// Radix picks its layout-effect hook when first imported, so the DOM must exist before the row loads.
const { document, window } = parseHTML("<!doctype html><html><body></body></html>");
Object.assign(globalThis, {
  document,
  window,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  Element: window.Element,
  Node: window.Node,
  Event: window.Event,
  CustomEvent: window.CustomEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});
// Just enough layout API for the menu's popper to mount; linkedom does no layout.
const noLayout = { getComputedStyle: () => ({ getPropertyValue: () => "" }) };
Object.assign(window, noLayout);
Object.assign(globalThis, noLayout, {
  ResizeObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
  MutationObserver: class {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  },
});
// Radix chose a no-op layout effect if a sibling file in this process loaded it before any DOM
// existed, and its menu then never mounts. Hand it React's real one.
const radixLayoutEffect = Bun.resolveSync(
  "@radix-ui/react-use-layout-effect",
  Bun.resolveSync("@radix-ui/react-portal", Bun.resolveSync("radix-ui", import.meta.dir)),
);
mock.module(radixLayoutEffect, () => ({ useLayoutEffect: React.useLayoutEffect }));
const { ConnectedRow } = await import("@/components/connect/ConnectedRow");

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

const app = (status: string, kind: "app_connection" | "app_scope" = "app_connection"): ConnectedItem => ({
  kind: "app",
  id: "connection-1",
  ref: "gmail",
  name: "Gmail",
  logoUrl: null,
  scopeType: "user",
  scopeId: "user-1",
  owner: { id: "user-1", displayName: "Sam" },
  mine: true,
  status,
  manage: { kind, id: "connection-1" },
});

/** Opens the row's manage menu with Enter, as a keyboard user would, and returns its item labels. */
async function menuItems(item: ConnectedItem): Promise<string[]> {
  if (root) act(() => root?.unmount());
  document.body.innerHTML = "<div id='root'></div>";
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root?.render(<ConnectedRow item={item} onChangeScope={() => {}} onRemove={() => {}} onSetPaused={() => {}} />);
  });
  const keydown = new window.Event("keydown", { bubbles: true, cancelable: true });
  Object.assign(keydown, { key: "Enter" });
  await act(async () => {
    container.querySelector('[aria-label="Manage Gmail"]')?.dispatchEvent(keydown);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return [...document.querySelectorAll('[role="menuitem"]')].map((node) => node.textContent?.trim() ?? "");
}

describe("ConnectedRow manage menu", () => {
  test("offers Pause for an active personal app, Resume for a paused one, and neither elsewhere", async () => {
    expect(await menuItems(app("active"))).toContain("Pause");
    expect(await menuItems(app("paused"))).toContain("Resume");
    const expired = await menuItems(app("expired"));
    expect(expired).toContain("Remove");
    expect(expired).not.toContain("Pause");
    expect(expired).not.toContain("Resume");
    expect(await menuItems(app("active", "app_scope"))).not.toContain("Pause");
  });
});
