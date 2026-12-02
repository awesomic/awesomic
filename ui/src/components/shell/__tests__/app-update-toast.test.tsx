import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { APP_UPDATE_TOAST_CLASS, AppUpdateToast } from "../app-update-toast";

let root: Root | null = null;

beforeAll(() => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

function render(onReload: () => void, onDismiss: () => void) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(<AppUpdateToast onReload={onReload} onDismiss={onDismiss} />));
  return container;
}

describe("AppUpdateToast", () => {
  test("shows 'Awesomic · Update ready' on one line, plus Reload and dismiss", () => {
    const container = render(
      () => {},
      () => {},
    );
    const pill = container.querySelector('[data-slot="app-update-toast"]');
    expect(pill?.textContent).toContain("Awesomic · Update ready");
    expect(container.querySelector('button[aria-label="Reload Awesomic"]')?.textContent).toBe("Reload");
    expect(container.querySelector('button[aria-label="Dismiss update notice"]')).not.toBeNull();
  });

  test("narrow phones get 'Update ready' instead of a clipped brand", () => {
    const container = render(
      () => {},
      () => {},
    );
    const text = container.querySelector('[data-slot="app-update-toast"] p');
    const [full, short] = Array.from(text?.children ?? []);
    expect(full?.textContent).toBe("Awesomic · Update ready");
    expect(full?.className).toContain("max-[375px]:hidden");
    expect(full?.firstElementChild?.className).toContain("flex-none");
    expect(short?.textContent).toBe("Update ready");
    expect(short?.className).toContain("hidden");
    expect(short?.className).toContain("max-[375px]:inline");
  });

  test("behind another toast it joins the shared soft-depth stack and hides its content", () => {
    const css = readFileSync(new URL("../chat-activity-toast.css", import.meta.url), "utf8");
    expect(APP_UPDATE_TOAST_CLASS).toBe("app-update-toast");
    expect(css).toContain(
      '[data-sonner-toast]:is(.chat-activity-toast, .app-update-toast)[data-expanded="false"][data-front="false"] :is([data-slot="chat-activity-toast"], [data-slot="app-update-toast"]) > * {\n  opacity: 0;',
    );
  });

  test("Reload and dismiss call their own handlers", () => {
    const calls: string[] = [];
    const container = render(
      () => calls.push("reload"),
      () => calls.push("dismiss"),
    );
    act(() => (container.querySelector('button[aria-label="Reload Awesomic"]') as HTMLButtonElement).click());
    act(() => (container.querySelector('button[aria-label="Dismiss update notice"]') as HTMLButtonElement).click());
    expect(calls).toEqual(["reload", "dismiss"]);
  });
});
