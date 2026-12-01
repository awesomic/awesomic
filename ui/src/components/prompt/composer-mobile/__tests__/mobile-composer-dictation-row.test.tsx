import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createRef, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { PromptComposerEditorHandle } from "@/components/prompt/PromptComposerEditor";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * A linkedom document with just enough layout for the row fit: a 200 px frame and 45 px controls.
 * `contents` wrappers lay out as their children, as in a browser.
 */
function installDom(): HTMLElement {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const getComputedStyle = (el: Element) =>
    ({ display: el.classList?.contains("contents") ? "contents" : "flex", columnGap: "6px" }) as CSSStyleDeclaration;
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

async function mountLayout(dictationTakesRow: boolean) {
  // Radix picks its layout-effect hook on import, so the document must exist first.
  const container = installDom();
  const { MobileComposerLayout } = await import("@/components/prompt/composer-mobile/MobileComposerLayout");
  const { TooltipProvider } = await import("@/components/ui");
  const noop = () => {};
  const render = (voiceBusy: boolean): ReactElement => (
    <TooltipProvider>
      <MobileComposerLayout
        collapsed={false}
        voiceBusy={voiceBusy}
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
            <button type="button">Agent</button>
            <button type="button">Project</button>
            <button type="button">Model</button>
            <button type="button">Effort</button>
          </>
        }
        singleActionRow
        addButtonFirst
        hideVoiceDeviceSelector
        dictationTakesRow={dictationTakesRow}
        minRowScale={0.6}
        onExpandForVoice={noop}
        onSubmit={noop}
        onVoiceTranscript={noop}
        onVoiceBusyChange={noop}
        onVoiceAutoStartConsumed={noop}
        onVoiceError={noop}
      />
    </TooltipProvider>
  );
  const root = createRoot(container);
  act(() => root.render(render(false)));
  const row = container.querySelector<HTMLElement>("[data-composer-fold] .flex-wrap");
  if (!row) throw new Error("picker row not rendered");
  const labels = () =>
    Array.from(row.querySelectorAll("button"))
      .filter((button) => !button.closest(".hidden"))
      .map((button) => button.getAttribute("aria-label") || button.textContent?.trim());
  return { root, row, render, labels };
}

// The voice control itself is idle here (no microphone in this document), and off a phone it keeps
// its microphone chooser beside the mic.
const VOICE = ["Use voice input", "Choose microphone"];

test("dictation takes the new-chat row in place, at the scale the row had", async () => {
  const { root, row, render, labels } = await mountLayout(true);
  const fitted = row.style.transform;
  expect(fitted).toMatch(/^scale\(0\.\d+\)$/);
  expect(labels()).toEqual(["Add", "Agent", "Project", "Model", "Effort", ...VOICE, "Send prompt"]);

  // Add, the pickers and Send step aside for the recording bar; the row keeps its scale, so the
  // composer keeps its height.
  act(() => root.render(render(true)));
  expect(row.style.transform).toBe(fitted);
  expect(labels()).toEqual(VOICE);
  expect(row.querySelector(".hidden")?.textContent).toContain("Agent");

  // The take over: the same row comes back, the pickers still mounted.
  act(() => root.render(render(false)));
  expect(row.style.transform).toBe(fitted);
  expect(labels()).toEqual(["Add", "Agent", "Project", "Model", "Effort", ...VOICE, "Send prompt"]);
  act(() => root.unmount());
});

test("without it, a dictating row keeps its pickers and lets the actions wrap, as in a chat", async () => {
  const { root, row, render, labels } = await mountLayout(false);
  expect(row.style.transform).toMatch(/^scale\(0\.\d+\)$/);

  act(() => root.render(render(true)));
  expect(row.style.transform).toBe("");
  expect(labels()).toEqual(["Agent", "Project", "Model", "Effort", ...VOICE, "Send prompt"]);
  expect(row.querySelector(".hidden")).toBeNull();
  act(() => root.unmount());
});
