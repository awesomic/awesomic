import { cva } from "class-variance-authority";
import { Check, ChevronDown, Folder, Layers, Search, SlidersHorizontal, X } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import {
  ArrowDown01Icon,
  Cancel01Icon,
  Search01Icon,
  SlidersHorizontalIcon,
  Tick02Icon,
} from "@/components/maia/hugeicons";
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
  Input,
  Label,
  RadioGroup,
  RadioGroupItem,
  Separator,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import type { HomeProjectOption, HomeTaskFilter } from "./home-filters";

const VISIBILITY_OPTIONS: ReadonlyArray<{ value: HomeTaskFilter; label: string }> = [
  { value: "all", label: "All tasks" },
  { value: "needs_you", label: "Needs you" },
  { value: "unread", label: "Unread" },
];

const ALL_PROJECTS = "all";

// With a leading control (the Agent / Human switch), search rests as a 40px search button and takes
// the whole row while it is in use; the field stays mounted so a tap opens the phone keyboard at once.
const searchFieldVariants = cva("relative min-w-0", {
  variants: { collapsed: { true: "w-10 flex-none", false: "flex-1" } },
});
// While search holds the row, the filter button steps aside for Cancel.
const filterTriggerVariants = cva(
  "relative size-10! shrink-0 rounded-full! after:absolute after:-inset-0.5 after:content-['']",
  { variants: { hidden: { true: "hidden", false: "" } } },
);
const searchInputVariants = cva(
  "h-10! rounded-full! border-border! bg-input/30! pl-9! [&::-webkit-search-cancel-button]:hidden",
  { variants: { collapsed: { true: "cursor-pointer pr-0! placeholder:text-transparent", false: "pr-9!" } } },
);

interface HomeMobileFiltersProps {
  className?: string;
  /** Sits before the search field, set off by a divider: the Agent / Human switch. */
  leading?: ReactNode;
  query: string;
  projectId: string;
  taskFilter: HomeTaskFilter;
  projects: readonly HomeProjectOption[];
  onQueryChange: (value: string) => void;
  onProjectChange: (value: string) => void;
  onTaskFilterChange: (value: HomeTaskFilter) => void;
}

/**
 * The phone's search row: the search field, and a filter button that opens the Filters sheet. With a
 * `leading` control, search rests as a button beside it and, once tapped, takes the row with Cancel. The
 * sheet edits a draft, so nothing on the board moves until "Show tasks"; the button carries a dot
 * while any filter is on, because the filters themselves are out of sight.
 */
export function HomeMobileFilters(props: HomeMobileFiltersProps) {
  const [open, setOpen] = useState(false);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [draftFilter, setDraftFilter] = useState<HomeTaskFilter>(props.taskFilter);
  const [draftProject, setDraftProject] = useState(props.projectId);
  const projectButtonRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const [searchOpen, setSearchOpen] = useState(props.query !== "");
  // A search in progress keeps the row open, also after the keyboard closes, so the query stays in view.
  const searchExpanded = !props.leading || searchOpen || props.query !== "";
  const cancelSearch = () => {
    props.onQueryChange("");
    setSearchOpen(false);
    searchInputRef.current?.blur();
  };
  const active = props.taskFilter !== "all" || props.projectId !== ALL_PROJECTS;
  const projectName = (id: string) =>
    id === ALL_PROJECTS
      ? "All projects"
      : (props.projects.find((project) => project.id === id)?.name ?? "All projects");

  const openFilters = (next: boolean) => {
    if (next) {
      setDraftFilter(props.taskFilter);
      setDraftProject(props.projectId);
    }
    setOpen(next);
  };
  const apply = () => {
    props.onTaskFilterChange(draftFilter);
    props.onProjectChange(draftProject);
    setOpen(false);
  };

  return (
    <div ref={rowRef} className={cn("flex items-center gap-2", props.className)}>
      {props.leading && !searchExpanded && (
        <>
          <div className="flex min-w-0 flex-1 *:flex-1">{props.leading}</div>
          <Separator orientation="vertical" className="mx-1 data-vertical:h-5 data-vertical:self-center" />
        </>
      )}
      <div className={searchFieldVariants({ collapsed: !searchExpanded })}>
        <ScopedIcon
          lucide={Search}
          hugeicons={Search01Icon}
          className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          ref={searchInputRef}
          type="search"
          value={props.query}
          onInput={(event) => props.onQueryChange(event.currentTarget.value)}
          onFocus={() => setSearchOpen(true)}
          onBlur={(event) => {
            // Focus moving within the row (Tab to Clear or Cancel) keeps it open; leaving it empty closes it.
            if (rowRef.current?.contains(event.relatedTarget as Node | null)) return;
            if (props.query === "") setSearchOpen(false);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && props.leading) cancelSearch();
          }}
          placeholder="Search tasks"
          aria-label="Search tasks"
          enterKeyHint="search"
          className={searchInputVariants({ collapsed: !searchExpanded })}
        />
        {props.query && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Clear search"
            className="absolute top-1/2 right-1 -translate-y-1/2 text-muted-foreground"
            // Keep focus in the field, so the open search stays ready for the next query.
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => props.onQueryChange("")}
          >
            <ScopedIcon lucide={X} hugeicons={Cancel01Icon} className="size-4" />
          </Button>
        )}
      </div>

      {props.leading && searchExpanded && (
        <Button
          type="button"
          variant="ghost"
          className="h-10! shrink-0 px-2! text-base font-medium animate-in fade-in-0"
          // Keep focus in the field: a blur would collapse the row and pull Cancel from under the tap.
          onPointerDown={(event) => event.preventDefault()}
          onClick={cancelSearch}
        >
          Cancel
        </Button>
      )}

      <Drawer direction="bottom" open={open} onOpenChange={openFilters}>
        {/* The trigger lets the sheet hand focus back to this button when it closes. */}
        <DrawerTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label={active ? "Filters, some on" : "Filters"}
            // 40px to line up with the search field; the ::after makes the hit area 44px. Pinned on purpose:
            // this bar also shows at tablet widths (768-1023px), where Mira's phone sizes do not apply.
            className={filterTriggerVariants({
              hidden: Boolean(props.leading) && searchExpanded,
            })}
          >
            <ScopedIcon lucide={SlidersHorizontal} hugeicons={SlidersHorizontalIcon} className="size-4" />
            {active && (
              <span
                aria-hidden
                className="absolute top-2 right-2 size-2 rounded-full border-2 border-muted bg-destructive"
              />
            )}
          </Button>
        </DrawerTrigger>
        <DrawerContent className="max-h-[85dvh]">
          <DrawerHeader className="flex-row items-center justify-between">
            <DrawerTitle className="text-base font-semibold">Filters</DrawerTitle>
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto! p-0! text-muted-foreground"
              onClick={() => {
                setDraftFilter("all");
                setDraftProject(ALL_PROJECTS);
              }}
            >
              Reset
            </Button>
          </DrawerHeader>
          <div className="flex flex-col gap-5 overflow-y-auto px-4 pb-2">
            <fieldset className="flex flex-col gap-3">
              <legend className="pb-3 text-xs font-medium text-muted-foreground">Task visibility</legend>
              <RadioGroup value={draftFilter} onValueChange={(value) => setDraftFilter(value as HomeTaskFilter)}>
                {VISIBILITY_OPTIONS.map((option) => (
                  <Label key={option.value} className="flex min-h-10 items-center gap-3 text-base font-normal">
                    <RadioGroupItem value={option.value} />
                    {option.label}
                  </Label>
                ))}
              </RadioGroup>
            </fieldset>
            <div className="flex flex-col gap-2">
              <span id="home-filter-project-label" className="text-xs font-medium text-muted-foreground">
                Project
              </span>
              <Button
                ref={projectButtonRef}
                id="home-filter-project-value"
                type="button"
                variant="outline"
                aria-haspopup="dialog"
                aria-labelledby="home-filter-project-label home-filter-project-value"
                className="h-11! justify-between font-normal"
                onClick={() => setProjectsOpen(true)}
              >
                <span className="truncate">{projectName(draftProject)}</span>
                <ScopedIcon lucide={ChevronDown} hugeicons={ArrowDown01Icon} className="size-4 text-muted-foreground" />
              </Button>
            </div>
          </div>
          <DrawerFooter className="pb-[calc(var(--app-inset-bottom)+1rem)]">
            {/* The sheet's controls pin 44px (h-11!) so they stay thumb-sized at tablet widths too,
                where Mira's phone sizes do not apply. */}
            <Button type="button" size="lg" className="h-11! w-full" onClick={apply}>
              Show tasks
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>

      <HomeProjectPicker
        open={projectsOpen}
        value={draftProject}
        projects={props.projects}
        onOpenChange={setProjectsOpen}
        returnFocusRef={projectButtonRef}
        onSelect={(id) => {
          setDraftProject(id);
          setProjectsOpen(false);
        }}
      />
    </div>
  );
}

/** "All projects" as its own sheet: a search once the list is long, then one row per project. */
function HomeProjectPicker(props: {
  open: boolean;
  value: string;
  projects: readonly HomeProjectOption[];
  onOpenChange: (open: boolean) => void;
  onSelect: (id: string) => void;
  /** It opens from the filter sheet without a trigger of its own, so it names where focus goes back. */
  returnFocusRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const visible = needle
    ? props.projects.filter((project) => project.name.toLowerCase().includes(needle))
    : props.projects;
  return (
    <Drawer
      direction="bottom"
      open={props.open}
      onOpenChange={(next) => {
        props.onOpenChange(next);
        if (!next) setQuery("");
      }}
    >
      <DrawerContent
        className="max-h-[85dvh]"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          props.returnFocusRef.current?.focus();
        }}
      >
        <DrawerHeader className="text-left!">
          <DrawerTitle className="text-base font-semibold">All projects</DrawerTitle>
        </DrawerHeader>
        <label className="relative mx-4 mb-2 block">
          <ScopedIcon
            lucide={Search}
            hugeicons={Search01Icon}
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search projects"
            aria-label="Search projects"
            className="h-10! rounded-lg! border-transparent! bg-muted! pl-9!"
          />
        </label>
        {/* One choice among the projects, so the rows read as a radio group rather than toggles. */}
        <div
          role="radiogroup"
          aria-label="Project"
          className="flex flex-col gap-0.5 overflow-y-auto px-2 pb-[calc(var(--app-inset-bottom)+1rem)]"
        >
          {!needle && (
            <ProjectRow
              icon={Layers}
              label="All projects"
              selected={props.value === ALL_PROJECTS}
              onSelect={() => props.onSelect(ALL_PROJECTS)}
            />
          )}
          {visible.map((project) => (
            <ProjectRow
              key={project.id}
              icon={Folder}
              label={project.name}
              selected={props.value === project.id}
              onSelect={() => props.onSelect(project.id)}
            />
          ))}
          {needle && visible.length === 0 && (
            <p className="px-3 py-4 text-sm text-muted-foreground">No projects match “{query.trim()}”</p>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  );
}

function ProjectRow(props: { icon: typeof Folder; label: string; selected: boolean; onSelect: () => void }) {
  const Icon = props.icon;
  return (
    <Button
      type="button"
      variant="ghost"
      role="radio"
      aria-checked={props.selected}
      className="h-11! justify-start gap-3 px-3! text-base font-normal"
      onClick={props.onSelect}
    >
      <Icon aria-hidden className="size-4 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate text-left">{props.label}</span>
      {props.selected && <ScopedIcon lucide={Check} hugeicons={Tick02Icon} className="size-4" />}
    </Button>
  );
}
