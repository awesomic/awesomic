import { describe, expect, test } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import type { FilesBreadcrumb } from "@/components/project/generated-file-tree";
import { FilesPanelTitle, SkillsPanelTitle } from "../agent-panel-title";

/**
 * The panel titles moved out of AgentV2Page with the tab work. These pin what the
 * header lets you do: every Files step but the last opens that place, and "Skills"
 * goes back to the list. The callbacks are read off the rendered element tree, so
 * no DOM is needed.
 */

type ButtonElement = ReactElement<{ onClick: () => void; children: ReactNode }>;

function buttons(node: ReactNode): ButtonElement[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  const own = node.type === "button" ? [node as ButtonElement] : [];
  return [...own, ...buttons(node.props.children)];
}

const label = (button: ButtonElement) => String(button.props.children);

const crumbs: FilesBreadcrumb[] = [
  { kind: "virtual_folder", label: "Brand", location: { projectId: "p1", realFolderId: null, virtualPath: ["Brand"] } },
  {
    kind: "virtual_folder",
    label: "Logos",
    location: { projectId: "p1", realFolderId: null, virtualPath: ["Brand", "Logos"] },
  },
];

describe("FilesPanelTitle", () => {
  test("Files opens the root and every crumb but the last opens that folder", () => {
    let roots = 0;
    const opened: string[] = [];
    const tree = FilesPanelTitle({
      crumbs,
      onOpenRoot: () => roots++,
      onOpenCrumb: (crumb) => opened.push(crumb.label),
    });

    const found = buttons(tree);
    expect(found.map(label)).toEqual(["Files", "Brand"]);

    for (const button of found) button.props.onClick();
    expect(roots).toBe(1);
    expect(opened).toEqual(["Brand"]);
  });

  test("the last crumb is the current page, not a link", () => {
    const html = renderToString(FilesPanelTitle({ crumbs, onOpenRoot: () => {}, onOpenCrumb: () => {} }));
    expect(html).toContain('aria-current="page"');
    expect(html.indexOf("Logos")).toBeGreaterThan(html.indexOf('aria-current="page"'));
  });

  test("at the root only Files is shown, as a button", () => {
    const tree = FilesPanelTitle({ crumbs: [], onOpenRoot: () => {}, onOpenCrumb: () => {} });
    expect(buttons(tree).map(label)).toEqual(["Files"]);
  });
});

describe("SkillsPanelTitle", () => {
  test("Skills goes back to the list and the skill name is the current page", () => {
    let backs = 0;
    const tree = SkillsPanelTitle({ skillName: "Brand voice", onBack: () => backs++ });

    const found = buttons(tree);
    expect(found.map(label)).toEqual(["Skills"]);
    found[0]?.props.onClick();
    expect(backs).toBe(1);
    expect(renderToString(tree)).toContain("Brand voice");
  });
});
