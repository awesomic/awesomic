import { cva } from "class-variance-authority";
import { ChevronDown } from "lucide-react";
import type { Project } from "@/api/projects";
import { FolderIcon, PlusIcon } from "@/components/icons";
import { ArrowDown01Icon, Folder01Icon } from "@/components/maia/hugeicons";
import {
  type PickerSurface,
  pickerItemVariants,
  ResponsiveCommandPicker,
} from "@/components/shared/responsive-command-picker";
import { Button, CommandEmpty, CommandGroup, CommandItem, CommandSeparator } from "@/components/ui";
import { ScopedIcon } from "@/components/ui/scoped-icon";

/** The "Add new project" entry's value, shared with the composer's project change handler. */
export const NEW_PROJECT_SENTINEL = "__new_project__";

const triggerVariants = cva("min-w-0 font-normal", {
  variants: {
    layout: {
      /** The desktop toolbar chip. */
      toolbar: "h-6! min-h-6 max-w-44 shrink gap-1.5 px-2",
      /** The floating phone composer's narrow toolbar, wider again past the phone breakpoint. */
      floating: "h-6! min-h-6 max-w-28 shrink gap-1.5 px-2 not-phone:max-w-44",
      /** The inline phone composer's icon-only control; its accessible name carries the project. */
      icon: "size-9 min-h-9 shrink-0 px-0",
      /** A full-width form field, e.g. the project of a new group with an agent. It matches a Select beside it, on a phone too. */
      field:
        "h-7! min-h-7 w-full justify-start gap-2 px-2.5 phone:h-10! phone:border-input phone:bg-input/20 phone:min-h-10 phone:px-3 phone:text-base [&>span]:flex-1 [&>span]:text-left [&>svg]:phone:size-4",
    },
  },
});

/**
 * The composer's project picker: searchable, a popover on desktop and a bottom sheet on a phone.
 * "Add new project" stays first, and the current project is checked.
 */
export function ComposerProjectPicker({
  mobile,
  layout,
  open,
  onOpenChange,
  projects,
  selectedProject,
  loading,
  disabled,
  createDisabled,
  onSelect,
  onCloseAutoFocus,
  placeholder = "Project",
}: {
  mobile: boolean;
  layout: "toolbar" | "floating" | "icon" | "field";
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: readonly Project[];
  selectedProject: Project | null;
  loading: boolean;
  disabled: boolean;
  /** A Free member cannot create a project. */
  createDisabled: boolean;
  /** A project id, or `NEW_PROJECT_SENTINEL`. */
  onSelect: (projectId: string) => void;
  onCloseAutoFocus?: ((event: Event) => void) | undefined;
  /** The trigger's text while nothing is picked. */
  placeholder?: string;
}) {
  const label = selectedProject
    ? selectedProject.name
    : projects.length === 0
      ? loading
        ? "Loading…"
        : "No projects"
      : placeholder;
  const pick = (projectId: string) => {
    onOpenChange(false);
    onSelect(projectId);
  };
  const trigger = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={disabled}
      aria-label={layout === "icon" ? `Project: ${label}` : "Project"}
      data-composer-project=""
      className={triggerVariants({ layout })}
    >
      {layout === "icon" ? (
        <ScopedIcon lucide={FolderIcon} hugeicons={Folder01Icon} className="size-4" />
      ) : (
        <>
          <ScopedIcon lucide={FolderIcon} hugeicons={Folder01Icon} className="size-3.5 shrink-0 text-foreground" />
          <span className="truncate text-foreground">{label}</span>
          <ScopedIcon
            lucide={ChevronDown}
            hugeicons={ArrowDown01Icon}
            className="size-3 shrink-0 text-muted-foreground"
          />
        </>
      )}
    </Button>
  );

  return (
    <ResponsiveCommandPicker
      mobile={mobile}
      open={open}
      onOpenChange={onOpenChange}
      trigger={trigger}
      title="Project"
      searchPlaceholder="Search projects…"
      selectedValue={selectedProject?.id}
      popoverClassName="w-72"
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {(query, surface) => (
        <ProjectPickerItems
          query={query}
          surface={surface}
          projects={projects}
          selectedProjectId={selectedProject?.id ?? null}
          createDisabled={createDisabled}
          onPick={pick}
        />
      )}
    </ResponsiveCommandPicker>
  );
}

/**
 * The project list — Add new project, then every project, filtered by `query` — for the project
 * picker and the new-chat settings card. Rows are `CommandItem`s, so a `Command` must hold it.
 */
export function ProjectPickerItems({
  query,
  surface,
  projects,
  selectedProjectId,
  createDisabled,
  disabled = false,
  onPick,
}: {
  query: string;
  surface: PickerSurface;
  projects: readonly Project[];
  selectedProjectId: string | null;
  createDisabled: boolean;
  /** Every row inert, for a project that cannot change right now; the caller says why. */
  disabled?: boolean;
  /** A project id, or `NEW_PROJECT_SENTINEL` for Add new project. */
  onPick: (projectId: string) => void;
}) {
  const needle = query.trim().toLowerCase();
  const matching = needle ? projects.filter((project) => project.name.toLowerCase().includes(needle)) : projects;
  return (
    <>
      {needle ? null : (
        <>
          <CommandGroup>
            <CommandItem
              value={NEW_PROJECT_SENTINEL}
              disabled={createDisabled || disabled}
              onSelect={() => onPick(NEW_PROJECT_SENTINEL)}
              className={pickerItemVariants({ surface })}
            >
              <PlusIcon className="size-4 shrink-0" />
              {createDisabled ? (
                <span className="flex min-w-0 flex-col">
                  Add new project
                  <span className="text-xs text-muted-foreground">Needs a plan</span>
                </span>
              ) : (
                "Add new project"
              )}
            </CommandItem>
          </CommandGroup>
          {projects.length > 0 ? <CommandSeparator /> : null}
        </>
      )}
      {matching.length > 0 ? (
        <CommandGroup>
          {matching.map((project) => (
            <CommandItem
              key={project.id}
              value={project.id}
              data-checked={project.id === selectedProjectId}
              disabled={disabled}
              onSelect={() => onPick(project.id)}
              className={pickerItemVariants({ surface })}
            >
              <FolderIcon className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{project.name}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      ) : null}
      <CommandEmpty>{`No project matches “${query.trim()}”`}</CommandEmpty>
    </>
  );
}
