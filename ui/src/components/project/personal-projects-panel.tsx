import { LayoutGrid, Plus } from "lucide-react";
import { SidebarMenu, SidebarMenuItem, SidebarMenuSub } from "../ui";
import { type PersonalProjectsRailProps, ProjectRows, SearchResults, TopItem } from "./personal-sidebar-view";

/**
 * The sidebar's search results as a list of their own: a panel shows them in place of its usual list while
 * the reader types (projects and chats alike, as the search returns them).
 */
export function RailSearchResults({ rail, tasks = false }: { rail: PersonalProjectsRailProps; tasks?: boolean }) {
  return (
    <SidebarMenuItem>
      <SidebarMenuSub className="mx-0 translate-x-0 border-l-0 px-0 phone:pl-1">
        <SearchResults
          query={rail.query}
          peopleEnabled={rail.peopleSearchEnabled}
          onPersonOpened={rail.onSearchPersonOpened}
          matches={rail.searchMatches}
          loading={rail.searchLoading}
          error={rail.searchError}
          hasMore={rail.searchHasMore}
          onMore={rail.onSearchMore}
          onClear={rail.onClearSearch}
          onProject={rail.onSearchProject}
          onChat={rail.onSearchChat}
          tasks={tasks}
        />
      </SidebarMenuSub>
    </SidebarMenuItem>
  );
}

/**
 * Level two for Projects: a new project, the All projects page, then every project with its chats (pinned
 * ones first, as the list orders them), or the search results while the reader types.
 */
export function PersonalProjectsPanel({ rail }: { rail: PersonalProjectsRailProps }) {
  return (
    <nav aria-label="Projects">
      <SidebarMenu>
        <TopItem icon={<Plus />} label="New project" onClick={rail.onCreateProject} />
        <TopItem
          icon={<LayoutGrid />}
          label="All projects"
          active={rail.projectsActive}
          onClick={rail.onOpenProjects}
        />
        {rail.query.trim() ? (
          <RailSearchResults rail={rail} />
        ) : (
          <SidebarMenuItem className="mt-2">
            <SidebarMenuSub className="mx-0 translate-x-0 border-l-0 px-0 phone:pl-1">
              {/* New project sits right above, so the empty list needs no button of its own. */}
              <ProjectRows {...rail} emptyAction={null} />
            </SidebarMenuSub>
          </SidebarMenuItem>
        )}
      </SidebarMenu>
    </nav>
  );
}
