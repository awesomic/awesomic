import { afterEach, describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

// The inspector now reads the team media allowlist, and `auth-store` touches
// localStorage while it is being imported — so the shim has to exist before the
// component module is pulled in. Same shape as ModelAvailabilitySection's test.
const storage = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, value);
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
  clear: () => {
    storage.clear();
  },
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
} as Storage;

const { allowedImageModelOptions, allowedVideoModelOptions, ProjectModelPolicy } = await import(
  "../VideoStudioInspector"
);

function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLSelectElement: window.HTMLSelectElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    CustomEvent: window.CustomEvent,
    getComputedStyle: () => ({ display: "block" }),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container };
}

describe("VideoStudioInspector project model policy", () => {
  let root: Root | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
  });

  it("filters excluded models while preserving an already-selected excluded value as blocked", () => {
    expect(
      allowedVideoModelOptions(["bytedance/seedance-2.0"], "").some((m) => m.value === "bytedance/seedance-2.0"),
    ).toBe(false);
    const selected = allowedVideoModelOptions(["bytedance/seedance-2.0"], "bytedance/seedance-2.0");
    expect(selected.find((m) => m.value === "bytedance/seedance-2.0")).toMatchObject({ disabled: true });
  });

  it("hides models the team forbids, and keeps a saved one visible as blocked rather than vanishing", () => {
    // A controlled <select> with no matching option renders as something else
    // entirely, so a person whose saved model was just forbidden would silently
    // see a different model as "chosen" and never learn why.
    const teamAllows = ["google/veo-3.1-lite"];
    const options = allowedVideoModelOptions([], "", teamAllows);
    expect(options.some((m) => m.value === "google/veo-3.1-lite")).toBe(true);
    expect(options.some((m) => m.value === "bytedance/seedance-2.0")).toBe(false);

    const withSaved = allowedVideoModelOptions([], "bytedance/seedance-2.0", teamAllows);
    const saved = withSaved.find((m) => m.value === "bytedance/seedance-2.0");
    expect(saved).toMatchObject({ disabled: true });
    // The team is the cause, and only the owner can undo it — "excluded" would
    // send the person to a project setting that cannot unblock them.
    expect(saved?.label).toContain("not allowed by team");
  });

  it("names the team as the cause when both the team and the project forbid the saved model", () => {
    // Same precedence the server applies in `resolveMediaModelDenial`.
    const saved = allowedVideoModelOptions(["bytedance/seedance-2.0"], "bytedance/seedance-2.0", [
      "google/veo-3.1-lite",
    ]).find((m) => m.value === "bytedance/seedance-2.0");
    expect(saved?.label).toContain("not allowed by team");
    expect(saved?.label).not.toContain("(excluded)");
  });

  it("leaves the project-only exclusion wording untouched", () => {
    const saved = allowedVideoModelOptions(["bytedance/seedance-2.0"], "bytedance/seedance-2.0", null).find(
      (m) => m.value === "bytedance/seedance-2.0",
    );
    expect(saved?.label).toContain("(excluded)");
  });

  it("treats a forbidden saved IMAGE model the same way as video, instead of dropping it", () => {
    // The image branch used to filter only. A controlled <select> with no
    // matching option renders a different model as chosen, so the two branches
    // have to behave identically; images simply have no project-level cause.
    const teamAllows = ["google/gemini-3.1-flash-image"];
    const options = allowedImageModelOptions("", teamAllows);
    expect(options.some((m) => m.value === "google/gemini-3.1-flash-image")).toBe(true);
    expect(options.some((m) => m.value === "google/gemini-3-pro-image")).toBe(false);

    const saved = allowedImageModelOptions("google/gemini-3-pro-image", teamAllows).find(
      (m) => m.value === "google/gemini-3-pro-image",
    );
    expect(saved).toMatchObject({ disabled: true });
    expect(saved?.label).toContain("not allowed by team");
  });

  it("leaves the image picker complete when the team set no image allowlist", () => {
    expect(allowedImageModelOptions("", null).length).toBeGreaterThan(1);
  });

  it("shows the durable exclusion controls even when no node is selected", () => {
    const dom = setupDom();
    root = dom.root;
    act(() => {
      root?.render(
        <ProjectModelPolicy
          excludedVideoModels={["bytedance/seedance-2.0-fast"]}
          disabled={false}
          onChange={() => {}}
        />,
      );
    });

    expect(dom.container.textContent).toContain("Model policy");
    expect(dom.container.textContent).toContain("Seedance 2.0 Fast");
    expect(dom.container.textContent).toContain("Excluded");
  });

  it("removes a model from the excluded list through the project control", () => {
    const calls: string[][] = [];
    const dom = setupDom();
    root = dom.root;
    act(() => {
      root?.render(
        <ProjectModelPolicy
          excludedVideoModels={["bytedance/seedance-2.0"]}
          disabled={false}
          onChange={(next) => calls.push(next)}
        />,
      );
    });
    const control = dom.container.querySelector('[aria-label="Exclude Seedance 2.0"]');
    if (!(control instanceof HTMLButtonElement)) throw new Error("missing Seedance policy control");
    act(() => control.dispatchEvent(new Event("click", { bubbles: true })));
    expect(calls).toEqual([[]]);
  });
});
