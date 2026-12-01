import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NativeExternalLinkPolicy } from "../NativeExternalLinkPolicy";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

beforeEach(async () => {
  const { document, window } = parseHTML(
    "<!doctype html><html><body><div id='root'></div><a id='unsafe' href='javascript:alert(1)'>unsafe</a><a id='internal' href='/tasks'>internal</a><a id='external' href='https://example.com'>external</a></body></html>",
  );
  Object.assign(globalThis, { document, window, Element: window.Element });
  Object.assign(window, { location: { origin: "https://studio.example" } });
  Object.assign(window, {
    __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] },
    Capacitor: { Plugins: { AwesomicShell: { openIOSSettings() {} } } },
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  await act(async () => root?.render(<NativeExternalLinkPolicy />));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  delete (window as Window & { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
  delete (window as Window & { Capacitor?: unknown }).Capacitor;
});

describe("NativeExternalLinkPolicy", () => {
  test("prevents only unsafe native-shell anchors", () => {
    for (const [id, prevented] of [
      ["unsafe", true],
      ["internal", false],
      ["external", false],
    ] as const) {
      const anchor = document.getElementById(id);
      if (!anchor) throw new Error(`missing ${id} anchor`);
      const event = document.createEvent("Event");
      event.initEvent("click", true, true);
      anchor.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(prevented);
    }
  });
});
