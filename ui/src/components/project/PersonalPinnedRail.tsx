import { Pin } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import type { SidebarNavigationProject } from "../../api/sidebar-navigation";
import { SidebarMenuItem, SidebarMenuSub } from "../ui";
import { Collapsible, CollapsibleContent } from "../ui/collapsible";
import { usePeopleRecents } from "./people-recents";
import { PeopleRailRow } from "./personal-sidebar-view";
import { RailSectionHeader } from "./rail-section-header";
import { usePinnedChatIds } from "./use-chat-pin";

type Zone = "tasks" | "messages";

const foldKey = (zone: Zone) => `${STORAGE_KEYS.messagesSectionCollapsed}.pinned.${zone}`;
function readFolded(zone: Zone): boolean {
  try {
    return localStorage.getItem(foldKey(zone)) === "true";
  } catch {
    return false;
  }
}
function persistFolded(zone: Zone, folded: boolean): void {
  try {
    localStorage.setItem(foldKey(zone), String(folded));
  } catch {
    // A refused write only loses the remembered fold.
  }
}

export function pinnedRailIncludes(zone: Zone, kind: string): boolean {
  return kind === "agent" || (zone === "messages" && (kind === "dm" || kind === "group_chat"));
}

/**
 * The Pinned section at the top of a side's list. Tasks holds the pinned agent chats (and, in the phone menu,
 * the pinned projects; on desktop they lead the Projects panel's own list); Chats holds every pinned chat:
 * the agent chats and the people chats (direct messages and groups; a thread folds into its group). A pinned item stays where it normally lives
 * too, so pinning never moves anything away: it only adds a shortcut at the top. Nothing pinned, nothing shown.
 */
export function PersonalPinnedRail({
  zone,
  query = "",
  projects = [],
  renderProject,
}: {
  zone: Zone;
  query?: string;
  /** The pinned projects (the Tasks side only). */
  projects?: readonly SidebarNavigationProject[];
  /** Draws one pinned project: the projects list's own row, so it opens to its chats the same way. */
  renderProject?: (project: SidebarNavigationProject) => ReactNode;
}) {
  const { rows } = usePeopleRecents();
  const pinnedIds = usePinnedChatIds();
  const [folded, setFolded] = useState(() => readFolded(zone));
  const needle = query.trim().toLowerCase();
  const chats = rows
    .filter((row) => pinnedIds.has(row.id) && pinnedRailIncludes(zone, row.kind))
    .filter(
      (row) =>
        !needle || (row.kind === "dm" ? (row.peer?.name ?? row.title) : row.title).toLowerCase().includes(needle),
    )
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.id.localeCompare(b.id));
  const shownProjects =
    zone === "tasks" ? projects.filter((project) => !needle || project.name.toLowerCase().includes(needle)) : [];
  if (chats.length === 0 && shownProjects.length === 0) return null;
  const open = !folded;
  return (
    <Collapsible asChild open={open}>
      <SidebarMenuItem>
        <RailSectionHeader
          icon={<Pin />}
          label="Pinned"
          tooltip="Pinned"
          open={open}
          onToggle={(next) => {
            setFolded(!next);
            persistFolded(zone, !next);
          }}
        />
        <CollapsibleContent>
          <SidebarMenuSub className="mx-0 translate-x-0 border-l-0 px-0 phone:pl-1">
            {renderProject
              ? shownProjects.map((project) => <Fragment key={project.id}>{renderProject(project)}</Fragment>)
              : null}
            {chats.map((row) => (
              <PeopleRailRow
                key={row.id}
                row={row}
                {...(zone === "messages" && row.kind === "agent" ? { keepSection: "messages" as const } : {})}
              />
            ))}
          </SidebarMenuSub>
        </CollapsibleContent>
      </SidebarMenuItem>
    </Collapsible>
  );
}
