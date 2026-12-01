/**
 * ImportMenu items factory — pure logic test.
 *
 * Asserts the active import sources, their order, and that callbacks are
 * wired to the right items. Rendering (dividers) is exercised manually in
 * /verify (matches the logic-only test style here).
 */

import { describe, expect, it, mock } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildImportMenuItems, ImportMenu } from "../ImportMenu";

describe("buildImportMenuItems", () => {
  it("emits the two composer items in order (AgentPromptBar)", () => {
    const items = buildImportMenuItems({
      onSelectPromptFiles: () => {},
      onSelectCodeFolder: () => {},
    });
    expect(items.map((i) => i.id)).toEqual(["attach_file", "file_folder"]);
  });

  it("offers no Figma entry — Figma is connected on the Apps page, not the composer", () => {
    const items = buildImportMenuItems({
      onSelectPromptFiles: () => {},
      onSelectCodeFolder: () => {},
    });
    expect(items.map((i) => i.label)).toEqual(["Attach file", "Link code folder"]);
    expect(items.some((i) => /figma/i.test(i.label))).toBe(false);
  });

  it("always emits `Link code folder` even without prompt files", () => {
    const items = buildImportMenuItems({ onSelectCodeFolder: () => {} });
    expect(items.map((i) => i.id)).toEqual(["file_folder"]);
  });

  it("groups attach items separately from the code folder (divider boundary)", () => {
    const items = buildImportMenuItems({
      onSelectPromptFiles: () => {},
      onSelectCodeFolder: () => {},
    });
    const groups = Object.fromEntries(items.map((i) => [i.id, i.group]));
    expect(groups.attach_file).toBe("attach");
    expect(groups.file_folder).toBe("code");
  });

  it("wires `Attach file` to onSelectPromptFiles", () => {
    const onSelectPromptFiles = mock(() => {});
    const items = buildImportMenuItems({ onSelectPromptFiles, onSelectCodeFolder: () => {} });
    items.find((i) => i.id === "attach_file")?.onSelect();
    expect(onSelectPromptFiles).toHaveBeenCalledTimes(1);
  });

  it("wires `Link code folder` to onSelectCodeFolder", () => {
    const onSelectCodeFolder = mock(() => {});
    const items = buildImportMenuItems({ onSelectCodeFolder });
    items.find((i) => i.id === "file_folder")?.onSelect();
    expect(onSelectCodeFolder).toHaveBeenCalledTimes(1);
  });

  it("renders the loading spinner for the icon-only trigger", () => {
    const html = renderToStaticMarkup(
      createElement(ImportMenu, {
        onSelectCodeFolder: () => {},
        triggerIcon: "plus",
        triggerLoading: true,
        triggerStyle: "icon-only",
      }),
    );

    expect(html).toContain("animate-spin");
  });
});
