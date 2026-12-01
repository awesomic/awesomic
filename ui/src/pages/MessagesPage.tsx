import { SearchX } from "lucide-react";
import { useMemo, useState } from "react";
import { Navigate } from "react-router-dom";
import { MobileChatSearchResults } from "@/components/chats/mobile-chat-search-results";
import { NewPeopleChat } from "@/components/chats/NewPeopleChat";
import { dmPeerIds } from "@/components/chats/people-search-matches";
import { getNavSection } from "@/components/nav/sections";
import { buildMessageSections, chatHasAgent, unreadFirst } from "@/components/project/messages-sections";
import { PeopleRecentRow, usePeopleRecents } from "@/components/project/people-recents";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import { useSidebarPeople } from "@/components/project/sidebar-people-results";
import { PhoneDockScrim } from "@/components/shell/phone-dock-scrim";
import {
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Input,
  ToggleGroup,
  ToggleGroupItem,
} from "@/components/ui";

/**
 * /messages on a phone: every direct message, group and chat with an agent in one list, unread chats first;
 * Unread and Agents narrow it. It is the screen the phone's Chats tab opens before any chat is chosen.
 * Wherever the two-level navigation runs, Chats opens Recents instead and this route redirects there.
 */
type ChatsFilter = "all" | "unread" | "agents";
export function MessagesPage() {
  const { rows, loaded, error, enabled, refresh } = usePeopleRecents();
  const mobile = useMobileViewport();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ChatsFilter>("all");
  const sections = useMemo(() => buildMessageSections(rows, { query }), [rows, query]);
  // One list: unread chats lead, the rest follow by activity. Unread and Agents narrow it, nothing more.
  const list = useMemo(
    () =>
      unreadFirst(
        sections.all.filter((row) =>
          filter === "unread" ? row.unread && !row.muted : filter === "agents" ? chatHasAgent(row) : true,
        ),
      ),
    [sections, filter],
  );
  const searching = Boolean(query.trim());
  // A phone search also lists teammates without a chat yet (people are neither unread nor agents).
  const people = useSidebarPeople(query, mobile && enabled && filter === "all", dmPeerIds(list));
  if (!enabled) return <Navigate to="/recents" replace />;
  // Wherever the two-level navigation runs, Chats opens Recents; this list is the phone's Chats screen.
  if (!mobile) {
    return <Navigate to={getNavSection("messages").homePath} replace />;
  }
  const filtering = searching || filter !== "all";
  const peopleShown = people.people.length > 0 || people.state !== "ready";
  return (
    <main className="style-mira recents-mobile-gutters h-app-screen overflow-y-auto pt-[calc(var(--app-inset-top)+1rem)] pb-[calc(var(--app-inset-bottom)+8rem)]">
      <PhoneDockScrim />
      <div className="mx-auto w-full max-w-3xl">
        <header className="mb-4 flex flex-wrap items-center gap-3">
          <h1 className="font-heading text-2xl font-semibold leading-tight text-foreground">Chats</h1>
          <Input
            aria-label="Search chats"
            placeholder="Search chats"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="ml-auto w-full max-w-none"
          />
        </header>
        <div className="mb-6 flex items-center justify-between gap-3">
          <ToggleGroup
            type="single"
            value={filter}
            onValueChange={(value) => value && setFilter(value as ChatsFilter)}
            variant="outline"
            spacing={0}
            aria-label="Filter chats"
          >
            <ToggleGroupItem value="all">All</ToggleGroupItem>
            <ToggleGroupItem value="unread" className="border-l-0!">
              Unread
            </ToggleGroupItem>
            <ToggleGroupItem value="agents" className="border-l-0!">
              Agents
            </ToggleGroupItem>
          </ToggleGroup>
          <NewPeopleChat variant="button" triggerVariant="outline" triggerClassName="w-auto" />
        </div>
        {!loaded && !error ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Loading chats…</p>
        ) : error ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Couldn’t load chats</EmptyTitle>
              <EmptyDescription role="alert">Check your connection and try again.</EmptyDescription>
            </EmptyHeader>
            <Button onClick={refresh}>Retry</Button>
          </Empty>
        ) : searching && (list.length > 0 || peopleShown) ? (
          <MobileChatSearchResults rows={list} people={people} />
        ) : list.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                {filtering ? (
                  <span className="inline-flex items-center gap-2">
                    <SearchX className="size-4" />
                    {filter === "all" ? "No chats or people match" : "No chats match"}
                  </span>
                ) : (
                  "No chats yet"
                )}
              </EmptyTitle>
              <EmptyDescription>
                {filtering
                  ? "Clear the search or switch to All to see everything."
                  : "Start a direct message or a group with your team."}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ul className="flex flex-col">
            {list.map((row) => (
              <li key={row.id}>
                <PeopleRecentRow row={row} refresh={refresh} shape="mobile" />
              </li>
            ))}
          </ul>
        )}
      </div>
    </main>
  );
}
