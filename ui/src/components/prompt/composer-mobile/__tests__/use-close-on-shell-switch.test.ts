/**
 * Folding or unfolding an iPhone Duo flips the shell mid-session. The composer's
 * picker sheets must close on that flip — and only on it: closing them on mount
 * or on an ordinary re-render would shut a sheet the user just opened.
 */

import { afterEach, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useCloseOnShellSwitch } from "../use-close-on-shell-switch";

let cleanup: (() => Promise<void>) | null = null;

afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

async function mount(mobile: boolean) {
  const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>');
  // Restored afterwards: bun shares one process across the suite.
  const installed = { document, window } as const;
  const saved = Object.fromEntries(
    [...Object.keys(installed), "IS_REACT_ACT_ENVIRONMENT"].map((key) => [
      key,
      (globalThis as Record<string, unknown>)[key],
    ]),
  );
  Object.assign(globalThis, installed, { IS_REACT_ACT_ENVIRONMENT: true });

  let closes = 0;
  function Host({ mobile: shell }: { mobile: boolean }) {
    // A fresh closure every render, as a component's inline callback is.
    useCloseOnShellSwitch(shell, () => {
      closes += 1;
    });
    return null;
  }
  const root: Root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  const render = async (shell: boolean) => {
    await act(async () => {
      root.render(createElement(Host, { mobile: shell }));
    });
  };
  await render(mobile);
  cleanup = async () => {
    await act(async () => root.unmount());
    Object.assign(globalThis, saved);
  };
  return { render, closes: () => closes };
}

test("mounting does not close anything", async () => {
  const harness = await mount(true);
  expect(harness.closes()).toBe(0);
});

test("re-rendering in the same shell does not close anything", async () => {
  const harness = await mount(true);
  await harness.render(true);
  await harness.render(true);
  expect(harness.closes()).toBe(0);
});

test("each switch between phone and desktop closes once", async () => {
  const harness = await mount(true);
  await harness.render(false);
  expect(harness.closes()).toBe(1);
  await harness.render(false);
  expect(harness.closes()).toBe(1);
  await harness.render(true);
  expect(harness.closes()).toBe(2);
});
