import { Menu } from "lucide-react";
import type { ComponentType } from "react";
import { keepSectionState } from "./keep-section";
import type { NavSectionId } from "./section-for-path";
import type { NavSection } from "./sections";

/** The phone's bottom bar: the rail's Chats, Tasks, Explore and Projects, then Menu, which opens the rail and panel as a sheet. */
export type MobileTabId = "messages" | "tasks" | "explore" | "projects" | "menu";

export interface MobileTab {
  id: MobileTabId;
  label: string;
  icon: ComponentType<{ className?: string }>;
  /** The rail section a tab opens; Menu opens the sheet, so it has none. */
  section?: NavSectionId;
  /** Where a tap on the open tab goes. Menu has none: it opens the sheet. */
  homePath: string | null;
}

/** The bar's tab name for the Tasks section: the page it opens is named My tasks. */
const TASKS_TAB_LABEL = "My tasks";

/** The sections the bar shows as tabs, in the bar's order. */
const BAR_SECTIONS: readonly Exclude<MobileTabId, "menu">[] = ["messages", "tasks", "explore", "projects"];

/** The bar's tabs: every visible rail section that is a tab, then Menu. */
export function mobileTabs(sections: readonly NavSection[]): MobileTab[] {
  const tabs: MobileTab[] = [];
  for (const id of BAR_SECTIONS) {
    const section = sections.find((candidate) => candidate.id === id);
    if (!section) continue;
    tabs.push({
      id,
      label: id === "tasks" ? TASKS_TAB_LABEL : section.label,
      icon: section.icon,
      section: id,
      homePath: section.homePath,
    });
  }
  tabs.push({ id: "menu", label: "Menu", icon: Menu, homePath: null });
  return tabs;
}

/** A tap on a tab: the page to open, and the location state that names the tab's section. */
export interface MobileTabNavigation {
  path: string;
  state: ReturnType<typeof keepSectionState>;
}

/**
 * Where a tap on a tab goes. The open tab goes to its home, as the rail's does; another tab to the page last
 * open in its section. The navigation names its section (`keepSectionState`), as the rail and the shortcuts
 * do: a chat page opened from Projects belongs to Tasks by route, so without it My tasks would leave Projects
 * open. Null for Menu, which opens the sheet.
 */
export function mobileTabNavigation(
  tab: MobileTab,
  active: boolean,
  remembered: string | null,
): MobileTabNavigation | null {
  if (!tab.homePath || !tab.section) return null;
  return { path: active || !remembered ? tab.homePath : remembered, state: keepSectionState(tab.section) };
}

/** The tab lit for the open section. Settings and Admin have no tab of their own, so the Menu that reaches them stays lit. */
export function activeMobileTab(section: NavSectionId): MobileTabId {
  return section === "settings" || section === "admin" ? "menu" : section;
}
