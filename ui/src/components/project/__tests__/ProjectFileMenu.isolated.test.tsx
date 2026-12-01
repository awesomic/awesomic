import { afterAll, describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { ProjectFile } from "../../../api/files";
import type { ProjectFolder } from "../../../api/folders";

// Radix picks its layout-effect hook when it is first imported, so the DOM has to
// exist before the menu module loads or an opened menu never portals its items.
const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
const DOM_GLOBALS = {
  document,
  window,
  Element: window.Element,
  Node: window.Node,
  Event: window.Event,
  CustomEvent: window.CustomEvent,
  HTMLElement: window.HTMLElement,
  // The menu's presence and popper read layout APIs linkedom does not ship.
  getComputedStyle: () => ({ animationName: "none" }),
  ResizeObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
  IS_REACT_ACT_ENVIRONMENT: true,
};
// Files that share this test process get their own globals back afterwards.
const previousGlobals = Object.fromEntries(
  Object.keys(DOM_GLOBALS).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);
Object.assign(globalThis, DOM_GLOBALS);
afterAll(() => {
  for (const [key, descriptor] of Object.entries(previousGlobals)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});
const { ProjectFileMenu } = await import("../ProjectFileMenu");

describe("ProjectFileMenu destination rendering", () => {
  it("does not traverse destination folders while the real Radix menu is closed", () => {
    let folderTraversals = 0;
    const folders = new Proxy(
      Array.from({ length: 100 }, (_, index) => ({
        id: `folder-${index}`,
        name: `Design resources ${index}`,
        parentFolderId: null,
      })) as ProjectFolder[],
      {
        get(target, property, receiver) {
          if (property === "map") folderTraversals += 1;
          return Reflect.get(target, property, receiver);
        },
      },
    );
    const file = {
      id: "brand-guide",
      projectId: "project-1",
      name: "brand-guide.md",
      parentFolderId: null,
      storagePath: "local/brand-guide.md",
    } as ProjectFile;

    const html = renderToStaticMarkup(
      <ProjectFileMenu
        file={file}
        folders={folders}
        canEdit
        onRename={() => undefined}
        onMove={() => undefined}
        onDelete={() => undefined}
      />,
    );

    expect(html).toContain('aria-label="File brand-guide.md actions"');
    expect(html).toContain('data-state="closed"');
    expect(folderTraversals).toBe(0);
  });

  it("names the Studio-tab action Open in new tab", async () => {
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    const root = createRoot(container as unknown as HTMLElement);
    const file = {
      id: "brand-guide",
      projectId: "project-1",
      name: "brand-guide.md",
      parentFolderId: null,
    } as ProjectFile;
    await act(async () => {
      root.render(
        <ProjectFileMenu
          file={file}
          folders={[]}
          canEdit
          onRename={() => undefined}
          onMove={() => undefined}
          onDelete={() => undefined}
        />,
      );
    });
    try {
      const trigger = document.querySelector('[aria-label="File brand-guide.md actions"]');
      await act(async () => {
        // linkedom has no KeyboardEvent; Radix opens the menu on the key alone.
        trigger?.dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true }), { key: "Enter" }));
      });

      expect(document.body.textContent).toContain("Open in new tab");
      expect(document.body.textContent).not.toContain("Open as tab");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
