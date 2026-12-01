import { Search, SlidersHorizontal } from "lucide-react";
import { FilterHorizontalIcon, Search01Icon } from "@/components/maia/hugeicons";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import { TABLET_TOUCH_BUTTON } from "@/lib/tablet-touch";

export interface HomeProjectOption {
  id: string;
  name: string;
}

/** "needs_you" keeps the old Needs-you column scannable now that it is a badge. */
export type HomeTaskFilter = "all" | "needs_you" | "unread";

const TASK_FILTER_LABELS: Record<HomeTaskFilter, string> = { all: "All", needs_you: "Needs you", unread: "Unread" };

interface HomeFiltersProps {
  query: string;
  projectId: string;
  taskFilter: HomeTaskFilter;
  projects: readonly HomeProjectOption[];
  onQueryChange: (value: string) => void;
  onProjectChange: (value: string) => void;
  onTaskFilterChange: (value: HomeTaskFilter) => void;
}

/** Desktop toolbar: search, then one Filter menu holding Show and Project, counting what is on. */
export function HomeFilters(props: HomeFiltersProps) {
  const active = (props.taskFilter !== "all" ? 1 : 0) + (props.projectId !== "all" ? 1 : 0);
  return (
    <div className="flex items-center gap-2">
      {/* Maia's field fills its parent (style-maia outranks utilities), so the width lives on this wrapper. */}
      <div className="w-56">
        <InputGroup>
          <InputGroupAddon>
            <ScopedIcon lucide={Search} hugeicons={Search01Icon} />
          </InputGroupAddon>
          <InputGroupInput
            value={props.query}
            onInput={(event) => props.onQueryChange(event.currentTarget.value)}
            placeholder="Search tasks"
            aria-label="Search tasks"
          />
        </InputGroup>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            className={TABLET_TOUCH_BUTTON}
            aria-label={active ? `Filter, ${active} on` : "Filter"}
          >
            <ScopedIcon lucide={SlidersHorizontal} hugeicons={FilterHorizontalIcon} />
            Filter
            {active > 0 && <Badge className="h-5 min-w-5 px-1.5 tabular-nums">{active}</Badge>}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Show</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={props.taskFilter}
              onValueChange={(value) => props.onTaskFilterChange(value as HomeTaskFilter)}
            >
              {(Object.keys(TASK_FILTER_LABELS) as HomeTaskFilter[]).map((key) => (
                <DropdownMenuRadioItem key={key} value={key}>
                  {TASK_FILTER_LABELS[key]}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel>Project</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={props.projectId} onValueChange={props.onProjectChange}>
              <DropdownMenuRadioItem value="all">All projects</DropdownMenuRadioItem>
              {props.projects.map((project) => (
                <DropdownMenuRadioItem key={project.id} value={project.id}>
                  {project.name}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
          {active > 0 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => {
                  props.onTaskFilterChange("all");
                  props.onProjectChange("all");
                }}
              >
                Clear filters
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
