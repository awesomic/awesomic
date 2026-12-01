import { PanelLeft } from "lucide-react";
import { Button, useSidebar } from "../ui";
import { cn } from "../ui/cn";
import type { NavSectionId } from "./section-for-path";

const NAV_PANEL_TITLES: Record<NavSectionId, string> = {
  tasks: "Tasks",
  projects: "Projects",
  messages: "Chats",
  explore: "Explore",
  settings: "Settings",
  admin: "Admin",
};

/** The panel's title and its fold button, on the line of the page tab's title (centre 30px). */
export function NavPanelTitleRow({ section, desktopApp }: { section: NavSectionId; desktopApp: boolean }) {
  const { toggleSidebar, isTabletDrawer } = useSidebar();
  return (
    <div className="mt-[calc(0.5rem+var(--app-inset-top))] flex h-11 shrink-0 items-center justify-between pr-2 pl-4">
      <h2 data-nav-panel-title className="font-heading text-sm font-semibold text-sidebar-foreground">
        {NAV_PANEL_TITLES[section]}
      </h2>
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={toggleSidebar}
        aria-label={isTabletDrawer ? "Hide sidebar" : "Collapse sidebar"}
        className={cn("text-muted-foreground not-phone:pointer-coarse:size-10!", desktopApp && "app-region-no-drag")}
      >
        <PanelLeft className="size-4" />
      </Button>
    </div>
  );
}
