import { afterAll, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { ComponentProps } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

let rejectUpdate: ((error: Error) => void) | null = null;
const update = mock(
  () =>
    new Promise<never>((_resolve, reject) => {
      rejectUpdate = reject;
    }),
);
const toastError = mock(() => undefined);

mock.module("@/api/sites", () => ({ updateSiteSearchIndexing: update }));
mock.module("sonner", () => ({ toast: { error: toastError } }));
mock.module("@/components/ui", () => ({
  Switch: ({
    checked,
    disabled,
    onCheckedChange,
    id,
  }: ComponentProps<"button"> & { checked: boolean; onCheckedChange(next: boolean): void }) => (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
    />
  ),
}));

const { SiteSearchIndexingControl } = await import("../SiteSearchIndexingControl");

afterAll(() => mock.restore());

function mount(): { container: HTMLElement; root: Root } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { container, root: createRoot(container) };
}

describe("SiteSearchIndexingControl", () => {
  test("turns indexing on optimistically and restores it when PATCH fails", async () => {
    const { container, root } = mount();
    await act(async () =>
      root.render(
        <SiteSearchIndexingControl
          projectId="project-1"
          siteId="site-1"
          searchIndexing={false}
          platformAccess="public"
          canEdit
        />,
      ),
    );
    const toggle = () => container.querySelector<HTMLButtonElement>('[role="switch"]');

    await act(async () => toggle()?.click());
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    expect(update).toHaveBeenCalledWith("project-1", "site-1", true);

    await act(async () => rejectUpdate?.(new Error("offline")));
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    expect(toastError).toHaveBeenCalledWith("Couldn't update search indexing: offline");
    act(() => root.unmount());
  });

  test("locks the switch off for a members-only site, even when indexing is saved on", async () => {
    update.mockClear();
    const { container, root } = mount();
    await act(async () =>
      root.render(
        <SiteSearchIndexingControl
          projectId="project-1"
          siteId="site-1"
          searchIndexing
          platformAccess="project"
          canEdit
        />,
      ),
    );
    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(toggle?.hasAttribute("disabled")).toBe(true);
    expect(container.textContent).toContain(
      "link stays out of search results while it's members-only. Custom domains are always public and indexable.",
    );
    await act(async () => toggle?.click());
    expect(update).not.toHaveBeenCalled();
    act(() => root.unmount());
  });
});
