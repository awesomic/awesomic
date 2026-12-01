import { HugeiconsIcon } from "@hugeicons/react";
import { PlusSignIcon } from "@/components/maia/hugeicons";
import { DisabledReasonTooltip } from "@/components/team-plans/disabled-reason-tooltip";
import { Button } from "@/components/ui";
import type { ProjectsFilterValue } from "@/lib/projects-filter";
import {
  ProjectsFilterChips,
  ProjectsSearchInput,
  type ProjectsViewMode,
  ProjectsViewToggleButton,
} from "../projects-toolbar";
import { MOBILE_HEADER_CREATE_CLASS } from "./MobileNewProjectCta";

interface MobileProjectsHeaderProps {
  filter: ProjectsFilterValue;
  onFilterChange: (next: ProjectsFilterValue) => void;
  view: ProjectsViewMode;
  onViewChange: (next: ProjectsViewMode) => void;
  query: string;
  onQueryChange: (next: string) => void;
  /** "7 projects · 2 pinned"; null while the first load runs. */
  summary: string | null;
  newProjectDisabledReason: string | undefined;
  onCreate: () => void;
}

/**
 * Same header as Chats: the title, then the search field with one round view-toggle button at its end (the
 * Chats "More actions" spot), then the filter chips. Maia (preset bbVKEbb) throughout: pill field, pill chips.
 */
export function MobileProjectsHeader({
  filter,
  onFilterChange,
  view,
  onViewChange,
  query,
  onQueryChange,
  summary,
  newProjectDisabledReason,
  onCreate,
}: MobileProjectsHeaderProps) {
  return (
    <header className="mb-4 flex flex-col gap-3 not-phone:hidden">
      <div className="flex h-7.5 w-full items-center justify-between gap-2">
        <h1 className="truncate font-heading text-2xl font-semibold leading-tight text-foreground">Projects</h1>
        <div className="flex shrink-0 items-center gap-2">
          {/* Held sideways only, where the floating button below stays hidden. */}
          <DisabledReasonTooltip reason={newProjectDisabledReason} className="hidden phone-landscape:inline-flex">
            <Button className={MOBILE_HEADER_CREATE_CLASS} disabled={!!newProjectDisabledReason} onClick={onCreate}>
              <HugeiconsIcon icon={PlusSignIcon} strokeWidth={2} aria-hidden data-icon="inline-start" />
              New project
            </Button>
          </DisabledReasonTooltip>
        </div>
      </div>
      {/* Search plus one round button, as on Chats: the field takes the row, the view toggle sits at its end. */}
      <div className="flex w-full items-center gap-2">
        <ProjectsSearchInput value={query} onChange={onQueryChange} className="min-w-0 flex-1" />
        <ProjectsViewToggleButton value={view} onChange={onViewChange} />
      </div>
      {/* Scrolls sideways when the chips outgrow a narrow phone instead of wrapping onto a second row. A sideways
          scroller clips vertically too, so 4px of padding (cancelled by the negative margin) keeps the chips' edges
          and focus ring whole. */}
      <div className="-mx-3 -my-1 no-scrollbar overflow-x-auto px-3 py-1">
        <ProjectsFilterChips value={filter} onChange={onFilterChange} className="w-max" />
      </div>
      {summary ? <p className="px-1 text-sm text-muted-foreground">{summary}</p> : null}
    </header>
  );
}
