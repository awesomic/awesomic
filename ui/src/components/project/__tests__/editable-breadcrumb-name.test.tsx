import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MobileSurfaceHeader } from "../../shell/nav-mobile/MobileSurfaceHeader";
import { EditableBreadcrumbName } from "../editable-breadcrumb-name";

const { document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
(globalThis as unknown as { document: Document }).document = document;
(globalThis as unknown as { window: Window }).window = document.defaultView as Window;
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const STORED = "Fix /vercel/sandbox/artifacts/projects/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/ui/src/a.tsx";

let mountedRoot: Root | null = null;
afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
});

function render(element: (renameRequest: number) => ReactElement): {
  host: HTMLElement;
  startRename: () => void;
} {
  const host = document.getElementById("root") as unknown as HTMLElement;
  mountedRoot = createRoot(host);
  act(() => mountedRoot?.render(element(0)));
  return { host, startRename: () => act(() => mountedRoot?.render(element(1))) };
}

describe("an editable chat title", () => {
  for (const [name, element] of [
    [
      "the desktop breadcrumb",
      (renameRequest: number) => (
        <EditableBreadcrumbName value={STORED} canEdit onRename={() => {}} renameRequest={renameRequest} />
      ),
    ],
    [
      "the phone header",
      (renameRequest: number) => (
        <MobileSurfaceHeader
          title={STORED}
          canEdit
          onRename={() => {}}
          onBack={() => {}}
          renameRequest={renameRequest}
        />
      ),
    ],
  ] as const) {
    test(`${name} shows readable paths and renames the stored title`, () => {
      const { host, startRename } = render(element);
      expect(host.textContent).toContain("Fix ./ui/src/a.tsx");
      expect(host.textContent).not.toContain("/vercel/");

      startRename();
      const input = host.querySelector("input");
      expect(input?.getAttribute("value") ?? (input as HTMLInputElement | null)?.value).toBe(STORED);
      expect(input?.getAttribute("aria-label")).toBe("Rename Fix ./ui/src/a.tsx");
    });
  }
});
