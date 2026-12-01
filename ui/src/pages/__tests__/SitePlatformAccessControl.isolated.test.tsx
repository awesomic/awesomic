import { afterAll, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

let rejectUpdate: ((error: Error) => void) | null = null;
const update = mock(
  () =>
    new Promise<never>((_resolve, reject) => {
      rejectUpdate = reject;
    }),
);
const toastError = mock(() => undefined);

mock.module("@/api/sites", () => ({ updateSitePlatformAccess: update }));
mock.module("sonner", () => ({ toast: { error: toastError } }));
mock.module("@/components/ui", () => ({
  RadioGroup: ({
    children,
    onValueChange,
    value,
    ...props
  }: ComponentProps<"div"> & { children: ReactNode; value: string; onValueChange(value: string): void }) => (
    <div {...props} role="radiogroup" data-value={value}>
      {children}
      <button type="button" onClick={() => onValueChange("public")}>
        Choose anyone
      </button>
    </div>
  ),
  RadioGroupItem: ({ value, ...props }: ComponentProps<"input"> & { value: string }) => (
    <input type="radio" value={value} {...props} />
  ),
}));

const { SitePlatformAccessControl } = await import("../SitePlatformAccessControl");

afterAll(() => mock.restore());

describe("SitePlatformAccessControl", () => {
  test("updates optimistically and restores the previous choice when PATCH fails", async () => {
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
    const root = createRoot(container);
    await act(async () =>
      root.render(<SitePlatformAccessControl projectId="project-1" siteId="site-1" platformAccess="project" canEdit />),
    );

    await act(async () => container.querySelector<HTMLButtonElement>("button")?.click());
    expect(container.querySelector('[role="radiogroup"]')?.getAttribute("data-value")).toBe("public");
    expect(update).toHaveBeenCalledWith("project-1", "site-1", "public");

    await act(async () => rejectUpdate?.(new Error("offline")));
    expect(container.querySelector('[role="radiogroup"]')?.getAttribute("data-value")).toBe("project");
    expect(toastError).toHaveBeenCalledWith("Couldn't update who can open this site: offline");
    act(() => root.unmount());
  });
});
