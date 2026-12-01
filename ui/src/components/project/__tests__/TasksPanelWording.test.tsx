import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { SidebarProvider } from "../../ui";
import { PersonalRecentsRail, SearchResults } from "../personal-sidebar-view";

const noop = () => {};

function recents(tasks?: boolean) {
  return renderToString(
    <MemoryRouter>
      <SidebarProvider>
        <PersonalRecentsRail
          {...(tasks === undefined ? {} : { tasks })}
          query="x"
          peopleEnabled={false}
          onPersonOpened={noop}
          recentsActive={false}
          recentsCollapsed={false}
          setRecentsCollapsed={noop}
          onOpenRecents={noop}
          recentTasks={[]}
          unreadCount={0}
          activeTaskId={null}
          readAt={{}}
          onSelectRecentTask={noop}
          onRenameRecentTask={async () => {}}
          onArchiveChat={noop}
          onMarkRecentUnread={noop}
          onOpenRecentTaskInTab={noop}
        />
      </SidebarProvider>
    </MemoryRouter>,
  );
}

function search(tasks: boolean | undefined, matches: { label: string }[]) {
  return renderToString(
    <MemoryRouter>
      <SidebarProvider>
        <SearchResults
          {...(tasks === undefined ? {} : { tasks })}
          query="x"
          peopleEnabled={false}
          onPersonOpened={noop}
          matches={matches.map((m, i) => ({
            kind: "chat" as const,
            id: `00000000-0000-4000-8000-00000000000${i}`,
            projectId: "00000000-0000-4000-8000-000000000099",
            label: m.label,
            activityAt: "2026-01-01T00:00:00.000Z",
          }))}
          loading={false}
          error={null}
          hasMore={false}
          onMore={noop}
          onClear={noop}
          onProject={noop}
          onChat={noop}
        />
      </SidebarProvider>
    </MemoryRouter>,
  );
}

describe("Tasks panel wording", () => {
  test("an empty Recents under Tasks says tasks; the plain sidebar keeps chats", () => {
    expect(recents(true)).toContain("No recent tasks");
    expect(recents(true)).not.toContain("No recent chats");
    expect(recents()).toContain("No recent chats");
  });

  test("search under Tasks says tasks; elsewhere it keeps projects and chats", () => {
    expect(search(true, [])).toContain("No matching tasks or projects");
    expect(search(undefined, [])).toContain("No matching projects or chats");
    expect(search(true, [{ label: "" }])).toContain("Untitled task");
    expect(search(undefined, [{ label: "" }])).toContain("Untitled chat");
  });
});
