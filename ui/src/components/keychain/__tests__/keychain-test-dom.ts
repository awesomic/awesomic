import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A fresh linkedom document wired as the global DOM, with the shims Radix overlays need. */
function installDom(): Document {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const getComputedStyle = () =>
    ({
      marginLeft: "0",
      marginRight: "0",
      marginTop: "0",
      paddingLeft: "0",
      paddingRight: "0",
      paddingTop: "0",
    }) as CSSStyleDeclaration;
  Object.assign(window, { getComputedStyle });
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLFormElement: window.HTMLFormElement,
    SVGElement: window.SVGElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MouseEvent: window.MouseEvent ?? window.Event,
    KeyboardEvent: window.KeyboardEvent ?? window.Event,
    MutationObserver: window.MutationObserver,
    NodeFilter: { SHOW_ELEMENT: 1 },
    getComputedStyle,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) => window.setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });
  // Radix radios read the native `checked` accessor off the input prototype; linkedom has none.
  const inputProto = window.HTMLInputElement.prototype as unknown as Record<string, unknown>;
  if (!Object.getOwnPropertyDescriptor(inputProto, "checked")?.set) {
    Object.defineProperty(inputProto, "checked", {
      configurable: true,
      get(this: Element) {
        return this.getAttribute("checked") != null;
      },
      set(this: Element, value: boolean) {
        if (value) this.setAttribute("checked", "");
        else this.removeAttribute("checked");
      },
    });
  }
  return document as unknown as Document;
}

// Radix picks its layout-effect hook when first imported, so a document must exist before the
// component under test is imported; every test then renders into a fresh one.
installDom();

export function setupKeychainDom(): { root: Root; body: HTMLElement } {
  const document = installDom();
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), body: document.body as unknown as HTMLElement };
}

export async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

export function inputByLabel(body: HTMLElement, labelText: string): HTMLInputElement {
  const label = [...body.querySelectorAll("label")].find((item) => item.textContent?.trim() === labelText);
  const field = document.getElementById(label?.getAttribute("for") ?? "");
  if (!(field instanceof HTMLInputElement)) throw new Error(`missing input: ${labelText}`);
  return field;
}

export function typeInto(field: HTMLInputElement, value: string): void {
  act(() => {
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export function buttonByText(body: HTMLElement, text: string): HTMLButtonElement {
  const match = [...body.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === text,
  );
  if (!match) throw new Error(`missing button: ${text}`);
  return match;
}

export function radioByLabel(body: HTMLElement, labelText: string): HTMLElement {
  const label = [...body.querySelectorAll("label")].find((item) => item.textContent?.trim() === labelText);
  const radio = document.getElementById(label?.getAttribute("for") ?? "");
  if (!radio) throw new Error(`missing radio: ${labelText}`);
  return radio as unknown as HTMLElement;
}

export function toggleByText(body: HTMLElement, text: string): HTMLElement {
  const match = [...body.querySelectorAll<HTMLElement>('[role="radio"],[data-slot="toggle-group-item"]')].find(
    (item) => item.textContent?.trim() === text,
  );
  if (!match) throw new Error(`missing toggle: ${text}`);
  return match;
}

export async function submitForm(body: HTMLElement): Promise<void> {
  const form = body.querySelector("form");
  if (!form) throw new Error("missing form");
  act(() => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();
  await flush();
}
