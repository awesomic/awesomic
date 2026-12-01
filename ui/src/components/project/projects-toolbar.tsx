import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import { Folder } from "lucide-react";
import {
  GridViewIcon,
  LeftToRightListBulletIcon,
  Search01Icon,
  UserIcon,
  UserMultipleIcon,
} from "@/components/maia/hugeicons";
import {
  Button,
  cn,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  ToggleGroup,
  ToggleGroupItem,
} from "@/components/ui";
import { PROJECTS_FILTER_KEYS, PROJECTS_FILTER_LABELS, type ProjectsFilterValue } from "@/lib/projects-filter";
import { TABLET_TOUCH_BUTTON } from "@/lib/tablet-touch";

export type ProjectsViewMode = "card" | "list";

/* "All projects" reuses the nav rail's Projects folder (`nav/sections.ts`), so the page and the rail
 * show one glyph for projects. */
const FILTER_CHIP_ICONS: Record<Exclude<ProjectsFilterValue, "all">, IconSvgElement> = {
  mine: UserIcon,
  team: UserMultipleIcon,
};

/** The page's own search field (Maia, preset bbVKEbb): filters the list as you type, desktop and phone. */
export function ProjectsSearchInput({
  value,
  onChange,
  className,
}: {
  value: string;
  onChange: (next: string) => void;
  className?: string;
}) {
  return (
    <InputGroup className={cn("phone:h-11!", className)}>
      <InputGroupAddon>
        <HugeiconsIcon icon={Search01Icon} strokeWidth={2} aria-hidden />
      </InputGroupAddon>
      <InputGroupInput
        type="search"
        className="phone:h-full! phone:text-base!"
        aria-label="Search projects"
        placeholder="Search projects"
        enterKeyHint="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </InputGroup>
  );
}

/** All / mine / team as pill chips: one tap instead of a menu, the same three values as before. */
export function ProjectsFilterChips({
  value,
  onChange,
  className,
}: {
  value: ProjectsFilterValue;
  onChange: (next: ProjectsFilterValue) => void;
  className?: string;
}) {
  return (
    <ToggleGroup
      type="single"
      value={value}
      onValueChange={(next) => next && onChange(next as ProjectsFilterValue)}
      variant="outline"
      size="sm"
      spacing={2}
      aria-label="Filter projects"
      className={className}
    >
      {PROJECTS_FILTER_KEYS.map((key) => (
        <ToggleGroupItem key={key} value={key} className={cn("phone:h-9! phone:text-sm", TABLET_TOUCH_BUTTON)}>
          {key === "all" ? (
            <Folder aria-hidden data-icon="inline-start" />
          ) : (
            <HugeiconsIcon icon={FILTER_CHIP_ICONS[key]} strokeWidth={2} aria-hidden data-icon="inline-start" />
          )}
          {PROJECTS_FILTER_LABELS[key]}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

/** Desktop list / grid switch, icon plus word; the phone uses `ProjectsViewToggleButton`. */
export function ProjectsViewSwitch({
  value,
  onChange,
}: {
  value: ProjectsViewMode;
  onChange: (next: ProjectsViewMode) => void;
}) {
  return (
    <ToggleGroup
      type="single"
      value={value}
      onValueChange={(next) => next && onChange(next as ProjectsViewMode)}
      variant="outline"
      size="sm"
      spacing={0}
      aria-label="View mode"
    >
      <ToggleGroupItem value="list" aria-label="List view" className={TABLET_TOUCH_BUTTON}>
        <HugeiconsIcon icon={LeftToRightListBulletIcon} strokeWidth={2} aria-hidden />
        List
      </ToggleGroupItem>
      <ToggleGroupItem value="card" aria-label="Card view" className={TABLET_TOUCH_BUTTON}>
        <HugeiconsIcon icon={GridViewIcon} strokeWidth={2} aria-hidden />
        Grid
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

/**
 * Phone view toggle: one round button beside the search field, the same outline icon button as the Chats
 * "More actions" button. It shows the view a tap switches to.
 */
export function ProjectsViewToggleButton({
  value,
  onChange,
}: {
  value: ProjectsViewMode;
  onChange: (next: ProjectsViewMode) => void;
}) {
  const next: ProjectsViewMode = value === "card" ? "list" : "card";
  return (
    <Button
      type="button"
      variant="outline"
      size="icon"
      aria-label={next === "list" ? "Switch to list view" : "Switch to grid view"}
      className="shrink-0 rounded-full"
      onClick={() => onChange(next)}
    >
      <HugeiconsIcon icon={next === "list" ? LeftToRightListBulletIcon : GridViewIcon} strokeWidth={2} aria-hidden />
    </Button>
  );
}

/** "7 projects · 2 pinned": what the list holds right now, under the current filter and search. */
export function projectsSummary(total: number, pinned: number): string {
  const projects = `${total} ${total === 1 ? "project" : "projects"}`;
  return pinned > 0 ? `${projects} · ${pinned} pinned` : projects;
}
