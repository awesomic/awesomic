import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { activeAdminSectionPath } from "../../../lib/admin-routes";
import { ADMIN_GROUPS, ADMIN_SECTIONS } from "../../../lib/admin-sections";
import { ADMIN_THEME_CLASS } from "../../../lib/admin-theme";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  cn,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  ThemeScope,
} from "../../ui";

/**
 * The lit section is navy with white text (#5016's active navigation colour, 8.45:1), so it reads apart from
 * the slate hover; hovering it keeps it navy.
 */
const ACTIVE_SECTION_CLASS =
  "data-[active=true]:bg-sidebar-primary data-[active=true]:text-sidebar-primary-foreground data-[active=true]:hover:bg-sidebar-primary data-[active=true]:hover:text-sidebar-primary-foreground";

/**
 * Level two for Admin: one collapsible menu per group, its sections as the submenu. The group holding the
 * current page starts open; the rest start closed, and each opens or closes on its own.
 */
export function AdminPanel() {
  const { pathname } = useLocation();
  // A detail page (a user's profile, their usage) keeps its section lit.
  const active = activeAdminSectionPath(
    pathname,
    ADMIN_SECTIONS.map((section) => section.path),
  );
  const activeGroup = ADMIN_SECTIONS.find((section) => section.path === active)?.group;
  // Only the groups the admin toggled are stored; an untouched group follows the current page.
  const [toggled, setToggled] = useState<Partial<Record<(typeof ADMIN_GROUPS)[number]["id"], boolean>>>({});

  return (
    // The theme scope rides on the list too: the phone's Menu sheet is not the desktop panel and carries no scope.
    <ThemeScope themeClass={ADMIN_THEME_CLASS}>
      <nav aria-label="Admin sections" className={ADMIN_THEME_CLASS}>
        <SidebarMenu>
          {ADMIN_GROUPS.map((group) => {
            const open = toggled[group.id] ?? group.id === activeGroup;
            return (
              <Collapsible
                key={group.id}
                asChild
                open={open}
                onOpenChange={(next) => setToggled((prev) => ({ ...prev, [group.id]: next }))}
              >
                <SidebarMenuItem>
                  <CollapsibleTrigger asChild>
                    <SidebarMenuButton className="font-medium phone:h-11">
                      <span className="truncate">{group.label}</span>
                      <ChevronRight
                        aria-hidden
                        className={cn("ml-auto size-4 transition-transform duration-150", open && "rotate-90")}
                      />
                    </SidebarMenuButton>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <SidebarMenuSub>
                      {ADMIN_SECTIONS.filter((section) => section.group === group.id).map((section) => (
                        <SidebarMenuSubItem key={section.path}>
                          <SidebarMenuSubButton
                            asChild
                            isActive={active === section.path}
                            className={ACTIVE_SECTION_CLASS}
                          >
                            <Link to={section.path} aria-current={active === section.path ? "page" : undefined}>
                              <span className="truncate">{section.label}</span>
                            </Link>
                          </SidebarMenuSubButton>
                          {section.Badge ? <section.Badge /> : null}
                        </SidebarMenuSubItem>
                      ))}
                    </SidebarMenuSub>
                  </CollapsibleContent>
                </SidebarMenuItem>
              </Collapsible>
            );
          })}
        </SidebarMenu>
      </nav>
    </ThemeScope>
  );
}
