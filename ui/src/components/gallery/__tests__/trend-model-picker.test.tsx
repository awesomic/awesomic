import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MAX_TREND_MODELS, TrendModelPicker, toggleTrendModel } from "../trend-model-picker";

let mounted: Root | null = null;

function render(value: string[], onChange: (models: string[]) => void, disabled = false): HTMLElement {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.getElementById("root") as unknown as HTMLElement;
  const root = createRoot(container);
  mounted = root;
  act(() => root.render(<TrendModelPicker id="models" value={value} onChange={onChange} disabled={disabled} />));
  return container;
}

afterEach(() => {
  if (mounted) act(() => mounted?.unmount());
  mounted = null;
});

describe("toggleTrendModel", () => {
  test("adds a missing model and removes a chosen one", () => {
    expect(toggleTrendModel(["codex"], "claude-code")).toEqual(["codex", "claude-code"]);
    expect(toggleTrendModel(["codex", "claude-code"], "codex")).toEqual(["claude-code"]);
  });

  test("never adds past the server's cap, but still removes", () => {
    const full = Array.from({ length: MAX_TREND_MODELS }, (_, i) => `model-${i}`);
    expect(toggleTrendModel(full, "codex")).toEqual(full);
    expect(toggleTrendModel(full, "model-0")).toHaveLength(MAX_TREND_MODELS - 1);
  });
});

describe("TrendModelPicker", () => {
  test("shows each chosen model as a labelled chip that can be removed", () => {
    const onChange = mock((_models: string[]) => {});
    const container = render(["claude-code", "unknown-id"], onChange);

    const chips = [...container.querySelectorAll("[data-trend-model-chip]")];
    expect(chips.map((chip) => chip.textContent)).toEqual(["Claude Code", "unknown-id"]);
    const remove = container.querySelector('[aria-label="Remove Claude Code"]');
    act(() => remove?.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(onChange).toHaveBeenCalledWith(["unknown-id"]);
  });

  test("offers to add models, and stops offering once the cap is reached", () => {
    const empty = render([], () => {});
    const trigger = empty.querySelector("#models") as HTMLButtonElement | null;
    expect(trigger?.textContent).toContain("Add models");
    expect(trigger?.disabled).toBe(false);
    act(() => mounted?.unmount());

    const full = render(
      Array.from({ length: MAX_TREND_MODELS }, (_, i) => `model-${i}`),
      () => {},
    );
    expect((full.querySelector("#models") as HTMLButtonElement | null)?.disabled).toBe(true);
  });

  test("a save in flight locks the chips and the trigger", () => {
    const container = render(["codex"], () => {}, true);
    expect((container.querySelector('[aria-label="Remove Codex"]') as HTMLButtonElement | null)?.disabled).toBe(true);
    expect((container.querySelector("#models") as HTMLButtonElement | null)?.disabled).toBe(true);
  });
});
