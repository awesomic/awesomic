import { describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ProjectFile } from "../../../api/files";
import { TableCell, TableRow } from "../../ui/table";
import type { ProjectListTreeRow } from "../project-list-tree";
import { VirtualProjectTable } from "../VirtualProjectTable";

function setupDom() {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  let activeElement: HTMLElement | null = null;
  Object.defineProperty(document, "activeElement", { configurable: true, get: () => activeElement });
  Object.defineProperties(window.HTMLElement.prototype, {
    offsetHeight: {
      configurable: true,
      get() {
        return this.tagName === "TBODY" ? 34 : 340;
      },
    },
    offsetWidth: { configurable: true, get: () => 800 },
    scrollHeight: { configurable: true, get: () => 3_400_000 },
    clientHeight: { configurable: true, get: () => 340 },
    focus: {
      configurable: true,
      value() {
        activeElement = this;
      },
    },
    scrollTo: {
      configurable: true,
      value({ top = 0 }: { top?: number }) {
        this.scrollTop = top;
        queueMicrotask(() => this.dispatchEvent(new window.Event("scroll")));
      },
    },
  });
  Object.assign(window, {
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0),
    cancelAnimationFrame: clearTimeout,
  });
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container, document, window };
}

describe("VirtualProjectTable", () => {
  it("bounds 100,000 mounted rows and reaches unmounted files by keyboard without losing selection", async () => {
    const { root, container, document, window } = setupDom();
    const rows: ProjectListTreeRow[] = Array.from({ length: 100_000 }, (_, index) => ({
      kind: "file",
      depth: 0,
      displayName: `Design note ${index + 1}`,
      file: { id: String(index + 1), name: `note-${index + 1}.md` } as ProjectFile,
    }));
    const opened: string[] = [];
    function Harness() {
      const [selected, setSelected] = useState<string | null>(null);
      return (
        <VirtualProjectTable
          rows={rows}
          renderRow={(row) => {
            if (row.kind !== "file") throw new Error("unexpected fixture row");
            return (
              <TableRow>
                <TableCell>
                  <button type="button" data-list-row="true" onClick={() => opened.push(row.file.id)}>
                    {row.displayName}
                  </button>
                  <button
                    type="button"
                    aria-pressed={selected === row.file.id}
                    onClick={() => setSelected(row.file.id)}
                  >
                    Select {row.file.id}
                  </button>
                </TableCell>
              </TableRow>
            );
          }}
        />
      );
    }
    const key = async (name: string) => {
      await act(async () => {
        const event = new window.Event("keydown", { bubbles: true });
        Object.defineProperty(event, "key", { value: name });
        (document.activeElement ?? container.querySelector("[data-testid]"))?.dispatchEvent(event);
      });
    };

    try {
      await act(async () => root.render(<Harness />));
      expect(container.querySelectorAll("[data-row-index]").length).toBeGreaterThan(0);
      expect(container.querySelectorAll("[data-row-index]").length).toBeLessThan(40);
      expect(container.textContent).toContain("Design note 1");
      expect(container.textContent).not.toContain("Design note 100000");

      await key("End");
      expect(document.activeElement?.textContent).toBe("Design note 100000");
      expect(container.querySelectorAll("[data-row-index]").length).toBeLessThan(40);
      await act(async () => {
        document.activeElement?.click();
        container.querySelector<HTMLButtonElement>('[data-row-index="99999"] [aria-pressed]')?.click();
      });
      expect(opened).toEqual(["100000"]);

      await key("Home");
      expect(document.activeElement?.textContent).toBe("Design note 1");
      // Cross the mounted range repeatedly, rather than stopping at its last row.
      for (let index = 0; index < 30; index += 1) await key("ArrowDown");
      expect(document.activeElement?.textContent).toBe("Design note 31");
      await key("End");
      expect(container.querySelector('[data-row-index="99999"] [aria-pressed]')?.getAttribute("aria-pressed")).toBe(
        "true",
      );
    } finally {
      await act(async () => root.unmount());
    }
  });
  it("keeps the virtualizer's spacers out of hit-testing so they cannot highlight like rows", async () => {
    const { root, container } = setupDom();
    const rows: ProjectListTreeRow[] = Array.from({ length: 200 }, (_, index) => ({
      kind: "file",
      depth: 0,
      displayName: `Design note ${index + 1}`,
      file: { id: String(index + 1), name: `note-${index + 1}.md` } as ProjectFile,
    }));
    function Harness() {
      return (
        <VirtualProjectTable
          rows={rows}
          rowKey={(row) => (row.kind === "file" ? row.file.id : "")}
          renderRow={(row) => (
            <TableRow>
              <TableCell>{row.kind === "file" ? row.displayName : null}</TableCell>
            </TableRow>
          )}
        />
      );
    }
    try {
      await act(async () => root.render(<Harness />));
      const spacers = [...container.querySelectorAll("tbody[aria-hidden='true'] tr")];
      expect(spacers.length).toBeGreaterThan(0);
      // `hover:bg-transparent` loses to `.cn-table-row:hover` on source order, so
      // the spacer used to light up under the cursor as an empty strip with
      // nothing to click. Being out of hit-testing is what actually removes it —
      // a DOM with no CSS engine cannot assert the paint, only the mechanism.
      for (const spacer of spacers) {
        expect(spacer.className).toContain("pointer-events-none");
        expect(spacer.className).not.toContain("hover:bg-transparent");
      }
    } finally {
      await act(async () => root.unmount());
    }
  });
});
