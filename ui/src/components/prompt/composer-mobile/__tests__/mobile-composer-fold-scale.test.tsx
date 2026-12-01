import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createRef, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { PromptComposerEditorHandle } from "@/components/prompt/PromptComposerEditor";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A linkedom document with just enough layout for the row fit: a 200 px frame and 45 px controls. */
function installDom(): HTMLElement {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const getComputedStyle = () => ({ display: "flex", columnGap: "6px" }) as CSSStyleDeclaration;
  const proto = window.HTMLElement.prototype as object;
  for (const [key, value] of [
    ["clientWidth", 200],
    ["offsetWidth", 45],
    ["offsetHeight", 45],
  ] as const) {
    Object.defineProperty(proto, key, { configurable: true, get: () => value });
  }
  Object.assign(window, { getComputedStyle });
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    SVGElement: window.SVGElement,
    MutationObserver: window.MutationObserver,
    getComputedStyle,
    navigator: window.navigator,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });
  const root = document.getElementById("root");
  if (!root) throw new Error("missing root");
  return root as unknown as HTMLElement;
}

test("folding the chat composer keeps the shrunk one-line row", async () => {
  // Radix picks its layout-effect hook on import, so the document must exist first.
  const container = installDom();
  const { MobileComposerLayout } = await import("@/components/prompt/composer-mobile/MobileComposerLayout");
  const { TooltipProvider } = await import("@/components/ui");
  const noop = () => {};
  const render = (collapsed: boolean): ReactElement => (
    <TooltipProvider>
      <MobileComposerLayout
        collapsed={collapsed}
        voiceBusy={false}
        submitting={false}
        disabled={false}
        canSubmit
        pendingVoiceStart={false}
        projectId={null}
        editorRef={createRef<PromptComposerEditorHandle>()}
        editorNode={<div />}
        addButton={<button type="button">Add</button>}
        settingsRow={
          <>
            <button type="button">Model</button>
            <button type="button">Effort</button>
            <button type="button">Context</button>
            <button type="button">Settings</button>
          </>
        }
        stopAction={<button type="button">Pause</button>}
        singleActionRow
        hideVoiceDeviceSelector
        onExpandForVoice={noop}
        onSubmit={noop}
        onVoiceTranscript={noop}
        onVoiceBusyChange={noop}
        onVoiceAnalyserChange={noop}
        onVoiceAutoStartConsumed={noop}
        onVoiceError={noop}
      />
    </TooltipProvider>
  );
  const root = createRoot(container);
  act(() => root.render(render(false)));
  const row = container.querySelector<HTMLElement>("[data-composer-fold] .flex-wrap");
  if (!row) throw new Error("picker row not rendered");
  const expanded = row.style.transform;
  expect(expanded).toMatch(/^scale\(0\.\d+\)$/);

  // The fold animates from the row's current height; releasing the fit here
  // would wrap the row onto two lines just as the composer closes.
  act(() => root.render(render(true)));
  expect(row.style.transform).toBe(expanded);
  act(() => root.unmount());
});
