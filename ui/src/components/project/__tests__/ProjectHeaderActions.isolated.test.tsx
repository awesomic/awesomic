import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";

// Same stubbing rule as ChatHeaderActions.isolated.test.tsx: everything below the header's own
// controls is stubbed, and the primitives keep the `data-slot` names the real ones carry.
const slot =
  (name: string) =>
  ({ children }: { children?: ReactNode }) => <div data-slot={name}>{children}</div>;
const passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;

mock.module("@/components/ui", () => ({
  DropdownMenu: passthrough,
  DropdownMenuContent: slot("menu-content"),
  DropdownMenuGroup: slot("menu-group"),
  DropdownMenuItem: ({ children, ...props }: { children?: ReactNode; "aria-current"?: string }) => (
    <div data-slot="menu-item" {...props}>
      {children}
    </div>
  ),
  DropdownMenuLabel: slot("menu-label"),
  DropdownMenuRadioGroup: passthrough,
  DropdownMenuRadioItem: passthrough,
  DropdownMenuSub: passthrough,
  DropdownMenuSubContent: passthrough,
  DropdownMenuSubTrigger: passthrough,
  DropdownMenuSeparator: () => null,
  DropdownMenuTrigger: passthrough,
  Button: ({ children, ...props }: { children?: ReactNode }) => <button {...props}>{children}</button>,
  Drawer: passthrough,
  DrawerTrigger: passthrough,
  DrawerContent: slot("drawer-content"),
  DrawerHeader: slot("drawer-header"),
  DrawerTitle: slot("drawer-title"),
  Popover: passthrough,
  PopoverAnchor: passthrough,
  PopoverTrigger: passthrough,
  PopoverContent: slot("popover-content"),
  Tooltip: passthrough,
  TooltipContent: () => null,
  TooltipTrigger: passthrough,
}));
mock.module("@/components/project/ProjectActivityFeed", () => ({ ProjectActivityFeed: () => null }));
mock.module("@/components/agent-tools/ProjectToolsSheet", () => ({ ProjectToolsDrawer: () => null }));
mock.module("@/components/project/use-project-tools-actions", () => ({
  useProjectToolsActions: () => ({
    prefetchToolCount: () => {},
    openApps: async () => {},
    openConnected: () => {},
    drawerProps: {},
  }),
}));

const { ProjectHeaderActions } = await import("../ProjectHeaderActions");

type Props = Parameters<typeof ProjectHeaderActions>[0];

function render(overrides: Partial<Props> = {}): string {
  return renderToString(
    <ProjectHeaderActions
      projectId="p1"
      mode="chats"
      showServer={false}
      canCreateChat
      onRename={() => {}}
      onNewChat={() => {}}
      onModeChange={() => {}}
      onOpenBrowser={() => {}}
      onPublish={() => {}}
      from="/projects/p1"
      sharingPanel={<div data-share-panel="true" />}
      activity={[]}
      {...overrides}
    />,
  ).replaceAll("<!-- -->", "");
}

const ROW = /<div data-slot="menu-item"[^>]*>(.*?)<\/div>/g;

/** The text of each row of the More menu, in order. */
function menuRows(html: string): string[] {
  return [...html.matchAll(ROW)].map((match) => (match[1] ?? "").replace(/<[^>]+>/g, "").trim());
}

/** The names of the header's own buttons, before the menu, in order. */
function headerButtons(html: string): string[] {
  const outside = html.split('data-slot="menu-content"')[0] ?? "";
  return [...outside.matchAll(/aria-label="([^"]+)"/g)].map((match) => match[1] ?? "");
}

describe("ProjectHeaderActions", () => {
  test("the header keeps three controls: New chat, Share and the project menu", () => {
    expect(headerButtons(render())).toEqual(["New chat", "Share", "Project menu"]);
  });

  test("the menu groups the project's actions, views, tools, then share and publish", () => {
    expect(menuRows(render({ showServer: true }))).toEqual([
      "Rename project",
      "History",
      "Chats",
      "Files",
      "Server",
      "Settings",
      "Skills",
      "Apps",
      "Connected",
      "Browser",
      "Share",
      "Publish",
    ]);
  });

  test("Server is a view only for a project that has one", () => {
    expect(menuRows(render({ showServer: false }))).not.toContain("Server");
  });

  test("Rename is offered only to a viewer who may rename", () => {
    expect(menuRows(render({ onRename: undefined }))).not.toContain("Rename project");
  });

  test("Browser is offered only where the app has browser tabs", () => {
    expect(menuRows(render({ onOpenBrowser: undefined }))).not.toContain("Browser");
  });

  test("a viewer who cannot start chats gets no New chat button", () => {
    expect(headerButtons(render({ canCreateChat: false }))).toEqual(["Share", "Project menu"]);
  });

  test("without a loaded sharing panel there is no Share glyph or row, but Publish stays", () => {
    const html = render({ sharingPanel: null });
    expect(headerButtons(html)).toEqual(["New chat", "Project menu"]);
    expect(menuRows(html)).not.toContain("Share");
    expect(menuRows(html)).toContain("Publish");
  });

  test("the open view is announced as current and carries the one check", () => {
    const html = render({ mode: "files" });
    expect(html.match(/aria-current="true"/g)?.length).toBe(1);
    const files = html.split('<div data-slot="menu-item"').find((row) => row.includes(">Files<"));
    expect(files).toContain('aria-current="true"');
  });

  test("an iPad lifts the header's buttons to a 40px tap, as the chat header does", () => {
    expect(render()).toContain("pointer-coarse:[&amp;_button]:min-h-10!");
  });

  test("the old header glyphs and rail are gone", () => {
    const html = render();
    expect(html).not.toContain('aria-label="History"');
    expect(html).not.toContain('aria-label="Sharing"');
    expect(html).not.toContain('aria-label="Skills and apps"');
    expect(html).not.toContain("Project navigation");
  });
});
