import { Check, ListFilter, Search, X } from "lucide-react";
import type { ReactNode } from "react";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import type { InboxCreatorFilter, InboxProject, InboxProjectFilter, InboxStatusFilter } from "./inbox-helpers";
import { INBOX_STATUS_OPTIONS } from "./inbox-helpers";

interface FilterOption {
  value: string;
  label: string;
}

interface InboxFiltersProps {
  query: string;
  status: InboxStatusFilter;
  projectId: InboxProjectFilter;
  creatorId: InboxCreatorFilter;
  projects: readonly InboxProject[];
  creators?: readonly { id: string; name: string }[];
  showCreatorFilter?: boolean;
  /** Narrow list (a chat is open): the three dropdowns collapse into one filter menu. */
  compact?: boolean;
  /** All / Unread toggle, rendered alongside the search field. */
  toggleSlot: ReactNode;
  onQueryChange: (query: string) => void;
  onStatusChange: (status: InboxStatusFilter) => void;
  onProjectChange: (projectId: InboxProjectFilter) => void;
  onCreatorChange: (creatorId: InboxCreatorFilter) => void;
}

/**
 * Wide list: one row of [toggle · selectors · search]. Narrow split list: the three
 * selectors collapse into a single square filter button with a two-level menu
 * (category → options), mirroring the composer model selector — minimal and tidy.
 */
export function InboxFilters({
  query,
  status,
  projectId,
  creatorId,
  projects,
  creators = [],
  showCreatorFilter = false,
  compact = false,
  toggleSlot,
  onQueryChange,
  onStatusChange,
  onProjectChange,
  onCreatorChange,
}: InboxFiltersProps) {
  const statusOptions: FilterOption[] = [...INBOX_STATUS_OPTIONS];
  const projectOptions: FilterOption[] = [
    { value: "all", label: "All projects" },
    ...projects.map((project) => ({
      value: project.id,
      label: project.kind === "inbox" ? `${project.name} inbox` : project.name,
    })),
  ];
  const creatorOptions: FilterOption[] = [
    { value: "all", label: "All teammates" },
    ...creators.map((creator) => ({ value: creator.id, label: creator.name })),
  ];

  const activeCount =
    (status !== "all" ? 1 : 0) + (projectId !== "all" ? 1 : 0) + (showCreatorFilter && creatorId !== "all" ? 1 : 0);

  const inlineSelectors = (
    <>
      <FilterSelect
        value={status}
        ariaLabel="Filter by status"
        clearLabel="Clear status filter"
        width="w-32"
        options={statusOptions}
        onChange={(value) => onStatusChange(value as InboxStatusFilter)}
      />
      <FilterSelect
        value={projectId}
        ariaLabel="Filter by project"
        clearLabel="Clear project filter"
        width="w-36"
        options={projectOptions}
        onChange={(value) => onProjectChange(value as InboxProjectFilter)}
      />
      {showCreatorFilter && (
        <FilterSelect
          value={creatorId}
          ariaLabel="Filter by teammate"
          clearLabel="Clear teammate filter"
          width="w-36"
          options={creatorOptions}
          onChange={(value) => onCreatorChange(value as InboxCreatorFilter)}
        />
      )}
    </>
  );

  const filterMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          className="relative size-7 shrink-0 p-0"
          aria-label="Filters"
          title="Filters"
        >
          <ListFilter className="size-3.5" />
          {activeCount > 0 && (
            <span className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-primary" aria-hidden />
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-52 p-1">
        <FilterCategory
          label="Status"
          options={statusOptions}
          value={status}
          onSelect={(value) => onStatusChange(value as InboxStatusFilter)}
        />
        <FilterCategory
          label="Project"
          options={projectOptions}
          value={projectId}
          onSelect={(value) => onProjectChange(value as InboxProjectFilter)}
        />
        {showCreatorFilter && (
          <FilterCategory
            label="Teammates"
            options={creatorOptions}
            value={creatorId}
            onSelect={(value) => onCreatorChange(value as InboxCreatorFilter)}
          />
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const search = (
    <label className="relative min-w-0 flex-1 basis-44">
      <Search
        aria-hidden
        className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/60"
      />
      <Input
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        placeholder="Search chats"
        aria-label="Search chats"
        className="pl-8!"
      />
    </label>
  );

  return (
    <div className="flex flex-wrap items-center gap-2">
      {toggleSlot}
      {compact ? filterMenu : inlineSelectors}
      {search}
    </div>
  );
}

function FilterSelect({
  value,
  ariaLabel,
  clearLabel,
  width,
  options,
  onChange,
}: {
  value: string;
  ariaLabel: string;
  clearLabel: string;
  width: string;
  options: FilterOption[];
  onChange: (value: string) => void;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className={width} aria-label={ariaLabel}>
        <SelectValue />
        {value !== "all" && (
          <FilterClearButton label={clearLabel} className="ml-auto" onClear={() => onChange("all")} />
        )}
      </SelectTrigger>
      <SelectContent>
        {options.map((opt) => (
          <SelectItem key={opt.value} value={opt.value}>
            {opt.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function FilterCategory({
  label,
  options,
  value,
  onSelect,
}: {
  label: string;
  options: FilterOption[];
  value: string;
  onSelect: (value: string) => void;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger className="flex min-h-7 w-full items-center gap-2 rounded-md px-2 py-1 text-xs/relaxed text-foreground hover:bg-accent data-[state=open]:bg-accent">
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {value !== "all" && <FilterClearButton label={`Clear ${label} filter`} onClear={() => onSelect("all")} />}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-h-72 w-52 overflow-y-auto p-1">
        {options.map((opt) => (
          <DropdownMenuItem key={opt.value} onSelect={() => onSelect(opt.value)}>
            <span className="min-w-0 flex-1 truncate text-foreground">{opt.label}</span>
            {opt.value === value && <Check className="size-3.5 shrink-0 text-foreground" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

// Inline reset affordance shown when a selector holds a non-default value. A focusable
// span (not <button>) since it nests inside the Select / submenu trigger buttons.
function FilterClearButton({ label, onClear, className }: { label: string; onClear: () => void; className?: string }) {
  return (
    <span
      role="button"
      tabIndex={0}
      aria-label={label}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        event.preventDefault();
        onClear();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          event.stopPropagation();
          onClear();
        }
      }}
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground",
        className,
      )}
    >
      <X className="size-3" />
    </span>
  );
}
