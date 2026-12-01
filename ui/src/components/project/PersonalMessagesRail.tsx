import { Bot, Clock, Hash, MessageCircle } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { Row } from "@/api/chat-v1-types";
import { NewPeopleChat } from "../chats/NewPeopleChat";
import { dmPeerIds } from "../chats/people-search-matches";
import { getNavSection } from "../nav/sections";
import { SidebarMenuItem, SidebarMenuSub, useCloseSidebarForNavigation } from "../ui";
import { Collapsible, CollapsibleContent } from "../ui/collapsible";
import {
  buildMessageSections,
  MESSAGES_RAIL_LIMIT,
  type MessagesSectionKey,
  persistCollapsed,
  readCollapsed,
  sectionUnreadMessages,
  visibleSectionRows,
} from "./messages-sections";
import { PersonalPinnedRail } from "./PersonalPinnedRail";
import { usePeopleRecents } from "./people-recents";
import { PeopleRailRow, RailAction, RailMessage, RailSkeleton } from "./personal-sidebar-view";
import { RailSectionHeader } from "./rail-section-header";
import { useMobileViewport } from "./recents-mobile/use-mobile-viewport";
import { SidebarPeopleResults, useSidebarPeople } from "./sidebar-people-results";

function Section({
  id,
  label,
  icon,
  rows,
  openForSearch,
  activeId,
  counted = true,
  showMore = true,
  footer,
}: {
  id: MessagesSectionKey;
  label: string;
  icon: ReactNode;
  rows: Row[];
  /** A search opens every section that has a match. */
  openForSearch: boolean;
  activeId: string | null;
  /** False leaves the number of new messages out of the heading (Recents repeats chats the other sections count). */
  counted?: boolean;
  /** False lists every given row and never offers "Show more". */
  showMore?: boolean;
  footer?: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(() => readCollapsed(id));
  const [expanded, setExpanded] = useState(false);
  if (!rows.length && !footer) return null;
  const open = openForSearch || !collapsed;
  const visible = visibleSectionRows(rows, { limit: showMore ? MESSAGES_RAIL_LIMIT : rows.length, expanded, activeId });
  const unread = counted ? sectionUnreadMessages(rows) : 0;
  return (
    <Collapsible asChild open={open}>
      <SidebarMenuItem>
        <RailSectionHeader
          icon={icon}
          label={label}
          tooltip={label}
          open={open}
          onToggle={(next) => {
            setCollapsed(!next);
            persistCollapsed(id, !next);
          }}
          count={unread}
          countLabel={`${unread} unread ${unread === 1 ? "message" : "messages"}`}
        />
        <CollapsibleContent>
          <SidebarMenuSub className="mx-0 translate-x-0 border-l-0 px-0 phone:pl-1">
            {visible.rows.map((row) => (
              <PeopleRailRow
                key={row.id}
                row={row}
                {...(row.kind === "agent" ? { keepSection: "messages" as const } : {})}
              />
            ))}
            {visible.hidden > 0 && (
              <RailAction
                className="pl-7.5"
                onClick={() => setExpanded(true)}
                ariaLabel={`Show ${visible.hidden} more ${label}`}
              >
                Show more ({visible.hidden})
              </RailAction>
            )}
            {showMore && expanded && rows.length > MESSAGES_RAIL_LIMIT && (
              <RailAction className="pl-7.5" onClick={() => setExpanded(false)} ariaLabel={`Show fewer ${label}`}>
                Show fewer
              </RailAction>
            )}
            {footer}
          </SidebarMenuSub>
        </CollapsibleContent>
      </SidebarMenuItem>
    </Collapsible>
  );
}

/**
 * The Chats side of the sidebar: "New chat" (the same row as "New task"), Pinned, then Recents (the newest
 * few chats of every kind, no number in its heading), Agents (chats with an agent), Direct messages and
 * Groups, each folding on its own with the number of new messages beside its name. Every list is newest
 * activity first; "Show more" never hides an unread chat or the one that is open. A chat sits in every
 * section it belongs to. A search drops Recents and Pinned and lists matching teammates without a chat yet
 * under Direct messages, so each person shows up once.
 */
export function PersonalMessagesRail({
  query,
  peopleEnabled,
  onPersonOpened,
}: {
  query: string;
  /** Chat on for the team: a search also lists matching teammates, and a tap opens the DM with them. */
  peopleEnabled: boolean;
  onPersonOpened: () => void;
}) {
  const mobile = useMobileViewport();
  const { rows, loaded, error } = usePeopleRecents();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const closeSidebar = useCloseSidebarForNavigation();
  const sections = buildMessageSections(rows, { query });
  const activeId = pathname.startsWith("/chats/") ? (pathname.split("/")[2] ?? null) : null;
  const searching = Boolean(query.trim());
  const total = sections.recents.length;
  // A search lists matching teammates inside Direct messages, like Slack; one already there is not repeated.
  const people = useSidebarPeople(query, peopleEnabled, dmPeerIds(sections.direct));
  const peopleRows = searching && (people.people.length > 0 || people.state !== "ready") && (
    <SidebarPeopleResults {...people} heading={false} onOpened={onPersonOpened} />
  );
  return (
    <>
      <SidebarMenuItem>
        <NewPeopleChat variant="menu-item" />
      </SidebarMenuItem>
      {/* Pinned chats also sit in their own sections, so a search leaves Pinned out too: one row per person. */}
      {!searching && <PersonalPinnedRail zone="messages" query={query} />}
      {!loaded && !error ? (
        <SidebarMenuSub className="mx-0 translate-x-0 border-l-0 px-0">
          <RailSkeleton />
          <RailSkeleton />
          <RailSkeleton />
        </SidebarMenuSub>
      ) : error ? (
        <SidebarMenuSub className="mx-0 translate-x-0 border-l-0 px-0">
          <RailMessage>Couldn’t load chats. Reload to try again.</RailMessage>
        </SidebarMenuSub>
      ) : total === 0 && !peopleRows ? (
        <SidebarMenuSub className="mx-0 translate-x-0 border-l-0 px-0">
          <RailMessage>
            {searching ? "No chats or people match." : "No chats yet. Start a direct message or a group."}
          </RailMessage>
        </SidebarMenuSub>
      ) : (
        <>
          {/* Recents only repeats chats the other sections list, so a search leaves it out. */}
          {!searching && (
            <Section
              id="recents"
              label="Recents"
              icon={<Clock />}
              rows={sections.recents}
              openForSearch={false}
              activeId={activeId}
              counted={false}
              showMore={false}
              footer={
                <RailAction
                  className="pl-7.5"
                  // The phone's Chats screen is the Messages page; wherever the two-level navigation runs it is Recents.
                  onClick={() => {
                    navigate(mobile ? "/messages" : getNavSection("messages").homePath);
                    // The sheet covers the page this opens; the tablet drawer closes the same way.
                    closeSidebar();
                  }}
                  ariaLabel="Open all chats"
                >
                  All chats
                </RailAction>
              }
            />
          )}
          <Section
            id="agents"
            label="Agents"
            icon={<Bot />}
            rows={sections.agents}
            openForSearch={searching}
            activeId={activeId}
          />
          <Section
            id="direct"
            label="Direct messages"
            icon={<MessageCircle />}
            rows={sections.direct}
            openForSearch={searching}
            activeId={activeId}
            footer={peopleRows}
          />
          <Section
            id="groups"
            label="Groups"
            icon={<Hash />}
            rows={sections.groups}
            openForSearch={searching}
            activeId={activeId}
          />
        </>
      )}
    </>
  );
}
