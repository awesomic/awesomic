import { CheckIcon, ChevronDownIcon, FolderIcon, LayersIcon, PlusIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { tabTargetForRoute } from "../../hooks/use-tab-route-sync";
import { viewTabOwners } from "../../lib/chat-view-tabs";
import { useProjectStore } from "../../stores/project-store";
import { DRAFT_KEY, NO_PROJECT_KEY } from "../../stores/tab-project-filter";
import { useTabTaskProjects } from "../../stores/tab-task-projects";
import { useTabsStore } from "../../stores/tabs-store";
import {
  Button,
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../ui";

type SwitcherProject = { id: string; name: string; status?: string; updatedAt?: string | null };

export function switcherProjects(
  projects: readonly SwitcherProject[],
  counts: ReadonlyMap<string, number>,
): { open: Array<{ id: string; name: string }>; rest: Array<{ id: string; name: string }> } {
  const known = new Map(projects.map((project) => [project.id, project] as const));
  const recency = (id: string) => known.get(id)?.updatedAt ?? "";
  const open = [...counts.keys()]
    .sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || recency(b).localeCompare(recency(a)))
    .map((id) => ({ id, name: known.get(id)?.name ?? "Project" }));
  const rest = projects
    .filter((project) => project.status !== "archived" && !counts.has(project.id))
    .sort((a, b) => recency(b.id).localeCompare(recency(a.id)))
    .map(({ id, name }) => ({ id, name }));
  return { open, rest };
}

export function matchProjects<T extends { name: string }>(items: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...items];
  const found = items.filter((item) => item.name.toLowerCase().includes(needle));
  return [
    ...found.filter((item) => item.name.toLowerCase().startsWith(needle)),
    ...found.filter((item) => !item.name.toLowerCase().startsWith(needle)),
  ];
}

const ALL_PROJECTS = "All projects";

const NEW_PROJECT_PATH = "/projects?create=1";

const NO_PROJECTS: never[] = [];

function Count({ value }: { value: number }) {
  return <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{value}</span>;
}

export function TabProjectFilter({ keys, filter }: { keys: ReadonlyMap<string, string>; filter: string | null }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const tabs = useTabsStore((state) => state.tabs);
  const projects = useProjectStore((state) => state.projects) ?? NO_PROJECTS;
  useEffect(() => {
    if (open) {
      void useProjectStore.getState().fetchProjects();
      useTabTaskProjects.getState().retryFailed();
    } else setQuery("");
  }, [open]);
  const owners = viewTabOwners(tabs);
  const chips = tabs.filter((tab) => !owners.has(tab.id));
  const counts = new Map<string, number>();
  for (const tab of chips) {
    const key = keys.get(tab.id);
    if (key && key !== DRAFT_KEY && key !== NO_PROJECT_KEY) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const listed = switcherProjects(projects, counts);
  const showAll = matchProjects([{ name: ALL_PROJECTS }], query).length > 0;
  const openShown = matchProjects(listed.open, query);
  const restShown = matchProjects(listed.rest, query);
  const nameOf = (id: string) => projects.find((project) => project.id === id)?.name ?? "Project";
  const choose = (projectId: string | null) => {
    setOpen(false);
    if (useTabsStore.getState().chooseProjectFilter(projectId, keys) || !projectId) return;
    const title = nameOf(projectId);
    useTabsStore
      .getState()
      .openTab({ ...tabTargetForRoute(`/projects/${encodeURIComponent(projectId)}`, "", null, title), title });
  };
  const createProject = () => {
    setOpen(false);
    navigate(NEW_PROJECT_PATH, { viewTransition: true });
  };
  const Icon = filter ? FolderIcon : LayersIcon;
  const label = filter ? nameOf(filter) : ALL_PROJECTS;
  const row = (id: string, name: string, count?: number) => (
    <CommandItem key={id} value={id} onSelect={() => choose(id)}>
      <FolderIcon />
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {filter === id && <CheckIcon />}
      {count !== undefined && <Count value={count} />}
    </CommandItem>
  );
  return (
    <div className="flex shrink-0 items-center">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            data-testid="tab-project-filter"
            aria-label={filter ? `Showing tabs of ${label}` : "Showing tabs of all projects"}
            title={label}
            className="app-region-no-drag h-8! w-40! shrink-0 justify-start gap-2 rounded-lg! bg-transparent px-2.5! text-sm! font-medium not-phone:pointer-coarse:h-10!"
          >
            <Icon className="size-3.5! shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-left">{label}</span>
            <ChevronDownIcon className="size-3.5! shrink-0 text-muted-foreground" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          sideOffset={6}
          className="max-h-(--radix-popover-content-available-height) w-72 overflow-hidden p-0"
        >
          <Command loop shouldFilter={false} className="min-h-0">
            <CommandInput placeholder="Find project" value={query} onValueChange={setQuery} />
            <CommandList className="max-h-none! min-h-0 overscroll-contain">
              {(showAll || openShown.length > 0) && (
                <CommandGroup data-testid="tab-project-filter-open">
                  {showAll && (
                    <CommandItem value="all-projects" onSelect={() => choose(null)}>
                      <LayersIcon />
                      <span className="min-w-0 flex-1 truncate">{ALL_PROJECTS}</span>
                      {!filter && <CheckIcon />}
                      <Count value={chips.length} />
                    </CommandItem>
                  )}
                  {openShown.map(({ id, name }) => row(id, name, counts.get(id) ?? 0))}
                </CommandGroup>
              )}
              {(showAll || openShown.length > 0) && restShown.length > 0 && <CommandSeparator alwaysRender />}
              {restShown.length > 0 && (
                <CommandGroup
                  data-testid="tab-project-filter-rest"
                  className="max-h-64! overflow-y-auto! overscroll-contain"
                >
                  {restShown.map(({ id, name }) => row(id, name))}
                </CommandGroup>
              )}
              {!showAll && openShown.length === 0 && restShown.length === 0 && (
                <div data-testid="tab-project-filter-empty" className="px-3 py-2 text-sm text-muted-foreground">
                  No projects found
                </div>
              )}
              <CommandGroup
                forceMount
                data-testid="tab-project-filter-footer"
                className="sticky bottom-0 z-10 border-t border-border/50 bg-popover"
              >
                <CommandItem value="new-project" forceMount onSelect={createProject}>
                  <PlusIcon />
                  New project
                </CommandItem>
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      <span aria-hidden data-testid="tab-project-divider" className="mx-2 h-5 w-px shrink-0 bg-border" />
    </div>
  );
}
