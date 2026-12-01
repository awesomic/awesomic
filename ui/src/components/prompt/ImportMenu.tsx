/**
 * ImportMenu — the composer "+" attach menu.
 *
 * Two items, no group-label headers (dividers only):
 *   - `onSelectPromptFiles` → "Attach file": OS file picker. Images ride along
 *     as vision input; every file is uploaded to the project on send.
 *   - `onSelectCodeFolder` → "Link code folder": OS folder picker.
 *
 * Figma lives on the Apps page (`/apps`) as a connectable Tool, not here: the
 * composer no longer offers a dedicated `.fig` entry. A `.fig` file is still
 * attachable through "Attach file", which accepts any type.
 *
 * One component owns the items so order, copy, and dividers stay consistent
 * across every composer that mounts it (PromptBar, NewChatTypeCards).
 */

import { Plus } from "lucide-react";
import { memo, useState } from "react";
import { PlusSignIcon } from "@/components/maia/hugeicons";
import { ArrowDownTrayIcon, FileGenericIcon, FolderIcon } from "../icons";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui";
import { ScopedIcon } from "../ui/scoped-icon";

export type ImportMenuPlacement =
  | "top-start"
  | "top-end"
  | "bottom-start"
  | "bottom-end"
  | "left-start"
  | "right-start";

export interface ImportMenuItemSpec {
  id: "attach_file" | "file_folder";
  /** Grouping key — a divider is drawn where the group changes. */
  group: "attach" | "code";
  label: string;
  onSelect: () => void;
}

export interface ImportMenuProps {
  onSelectCodeFolder: () => void;
  /** "Attach file" — prompt attachments (vision + project upload on send). */
  onSelectPromptFiles?: () => void;
  /** Disable the trigger entirely (e.g. while a chip is being persisted). */
  disabled?: boolean;
  /** Trigger tooltip when disabled. */
  disabledTitle?: string;
  /** Show a spinner in the trigger (e.g. an upload in flight). */
  triggerLoading?: boolean;
  /**
   * Menu panel placement relative to the trigger. Default `top-start` floats
   * the panel above — correct for bottom-anchored composers (PromptBar).
   */
  placement?: ImportMenuPlacement;
  /**
   * Visual style for the trigger button.
   *   - `icon-only` (default): icon-shaped ghost Button.
   *   - `secondary`: inline secondary-styled Button at matching height.
   */
  triggerStyle?: "icon-only" | "secondary";
  /** Trigger icon. `down-tray` (default) reads as "import"; `plus` as "add". */
  triggerIcon?: "down-tray" | "plus";
}

/**
 * Build the menu items in source order. Exported so tests can assert ids /
 * wiring without rendering React (matches the logic-only test style here).
 */
export function buildImportMenuItems(opts: {
  onSelectCodeFolder: () => void;
  onSelectPromptFiles?: () => void;
}): ImportMenuItemSpec[] {
  const items: ImportMenuItemSpec[] = [];
  if (opts.onSelectPromptFiles) {
    items.push({ id: "attach_file", group: "attach", label: "Attach file", onSelect: opts.onSelectPromptFiles });
  }
  items.push({ id: "file_folder", group: "code", label: "Link code folder", onSelect: opts.onSelectCodeFolder });
  return items;
}

function iconForItem(id: ImportMenuItemSpec["id"]) {
  if (id === "attach_file") return <FileGenericIcon className="w-4 h-4" />;
  return <FolderIcon className="w-4 h-4" />;
}

function placementToSideAlign(placement: ImportMenuPlacement): {
  side: "top" | "bottom" | "left" | "right";
  align: "start" | "end";
} {
  if (placement.startsWith("top")) return { side: "top", align: placement.endsWith("end") ? "end" : "start" };
  if (placement.startsWith("bottom")) return { side: "bottom", align: placement.endsWith("end") ? "end" : "start" };
  if (placement.startsWith("left")) return { side: "left", align: "start" };
  return { side: "right", align: "start" };
}

export const ImportMenu = memo(function ImportMenu({
  onSelectCodeFolder,
  onSelectPromptFiles,
  disabled,
  disabledTitle,
  triggerLoading,
  placement = "top-start",
  triggerStyle = "icon-only",
  triggerIcon = "down-tray",
}: ImportMenuProps) {
  const [open, setOpen] = useState(false);
  const items = buildImportMenuItems({
    onSelectCodeFolder,
    ...(onSelectPromptFiles ? { onSelectPromptFiles } : {}),
  });

  const triggerGlyph = (className?: string) =>
    triggerIcon === "plus" ? (
      <ScopedIcon lucide={Plus} hugeicons={PlusSignIcon} className={className} />
    ) : (
      <ArrowDownTrayIcon className={className} />
    );
  const Spinner = (
    <span className="size-4 rounded-full border-2 border-text-secondary border-t-transparent animate-spin" />
  );

  if (disabled) {
    if (triggerStyle === "secondary") {
      return (
        <span title={disabledTitle ?? "Attach files"}>
          <Button
            variant="secondary"
            size="default"
            disabled
            aria-label="Attach files"
            className="h-9 min-h-9 shrink-0 px-2.5"
          >
            {triggerLoading ? Spinner : triggerGlyph("size-4")}
          </Button>
        </span>
      );
    }
    return (
      <span title={disabledTitle ?? "Attach files"}>
        <Button variant="ghost" size="icon" aria-label="Attach files" disabled>
          {triggerLoading ? Spinner : triggerGlyph()}
        </Button>
      </span>
    );
  }

  const { side, align } = placementToSideAlign(placement);

  // Draw a divider where the group changes (never before the first item).
  let lastGroup: ImportMenuItemSpec["group"] | undefined;
  const rendered: React.ReactNode[] = [];
  items.forEach((item) => {
    if (lastGroup !== undefined && item.group !== lastGroup) {
      rendered.push(<DropdownMenuSeparator key={`sep-${item.group}`} />);
    }
    lastGroup = item.group;
    rendered.push(
      <DropdownMenuItem key={item.id} onSelect={() => item.onSelect()}>
        {iconForItem(item.id)}
        <span className="flex-1 truncate">{item.label}</span>
      </DropdownMenuItem>,
    );
  });

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        {triggerStyle === "secondary" ? (
          <Button
            variant="secondary"
            size="default"
            aria-label="Attach files"
            className="h-9 min-h-9 shrink-0 px-2.5"
            title="Attach files"
          >
            {triggerLoading ? Spinner : triggerGlyph("size-4")}
          </Button>
        ) : (
          <Button variant="ghost" size="icon" aria-label="Attach files">
            {triggerLoading ? Spinner : triggerGlyph()}
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent side={side} align={align} className="w-72" aria-label="Attach files">
        {rendered}
      </DropdownMenuContent>
    </DropdownMenu>
  );
});
