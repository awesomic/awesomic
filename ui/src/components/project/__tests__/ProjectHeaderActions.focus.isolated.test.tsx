import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// A mounted check of the history popover's focus hand-back. The popover hangs from the More button
// through an anchor only, so Radix has no trigger to give focus to when it closes; the header does it.
// Everything below the header's own controls is stubbed; the popover content hands its handlers to the test.
interface PopoverHandlers {
  onCloseAutoFocus?: (event: Event) => void;
  onInteractOutside?: (event: Event) => void;
}
let popoverHandlers: PopoverHandlers = {};
const passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
const slot =
  (name: string) =>
  ({ children }: { children?: ReactNode }) => <div data-slot={name}>{children}</div>;

mock.module("@/components/ui", () => ({
  DropdownMenu: passthrough,
  DropdownMenuContent: slot("menu-content"),
  DropdownMenuGroup: slot("menu-group"),
  DropdownMenuItem: slot("menu-item"),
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
  PopoverContent: ({ children, ...handlers }: { children?: ReactNode } & PopoverHandlers) => {
    popoverHandlers = { ...popoverHandlers, ...handlers };
    return <div data-slot="popover-content">{children}</div>;
  },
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

let mountedRoot: Root | null = null;
afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  popoverHandlers = {};
});

async function mountHeader(): Promise<HTMLButtonElement> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  mountedRoot = createRoot(container);
  await act(async () => {
    mountedRoot?.render(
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
        sharingPanel={null}
        activity={[]}
      />,
    );
  });
  const more = container.querySelector('button[aria-label="Project menu"]') as HTMLButtonElement | null;
  if (!more) throw new Error("the More button did not render");
  return more;
}

function closeEvent() {
  let prevented = false;
  return { event: { preventDefault: () => (prevented = true) } as unknown as Event, wasPrevented: () => prevented };
}

describe("ProjectHeaderActions history popover focus", () => {
  test("closing with Escape hands focus back to the More button and stops Radix dropping it", async () => {
    const more = await mountHeader();
    const focus = mock(() => {});
    more.focus = focus;
    const { event, wasPrevented } = closeEvent();
    popoverHandlers.onCloseAutoFocus?.(event);
    expect(wasPrevented()).toBe(true);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  test("clicking somewhere else keeps the focus where the user put it, once", async () => {
    const more = await mountHeader();
    const focus = mock(() => {});
    more.focus = focus;
    popoverHandlers.onInteractOutside?.({} as Event);
    popoverHandlers.onCloseAutoFocus?.(closeEvent().event);
    expect(focus).not.toHaveBeenCalled();
    // The next close, by keyboard, takes focus back again.
    popoverHandlers.onCloseAutoFocus?.(closeEvent().event);
    expect(focus).toHaveBeenCalledTimes(1);
  });
});
