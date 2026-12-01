import { cva } from "class-variance-authority";
import { ArrowLeft } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { Button } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { MOBILE_SURFACE_TITLE_CLASS } from "@/components/ui/mobile-surface-title";
import { INLINE_RENAME_INPUT_CLASS, useInlineRename, useRenameRequest } from "@/hooks/use-inline-rename";
import { displayPaths } from "@/lib/display-paths";

interface MobileSurfaceHeaderProps {
  title: string;
  canEdit: boolean;
  onRename: (next: string) => void;
  onBack: () => void;
  backLabel?: string;
  status?: ReactNode;
  actions?: ReactNode;
  /**
   * Rename asked for from outside the header — the chat's own actions menu, which
   * is where a finger looks for it. Any change to this value starts the edit, so
   * the caller bumps a counter rather than tracking a boolean.
   */
  renameRequest?: number;
  /**
   * "framed" (default): bordered 44px buttons that line up with a nav row below.
   * "plain": borderless 44px glyphs, for a header that is the only row (the chat).
   */
  actionsStyle?: "framed" | "plain";
}

// The header's controls come from desktop as bare icon-sm glyphs; on a phone
// they grow to the back arrow's 44px. Framed, they share one rhythm with a nav
// row below and the last icon of each lines up over the other.
const mobileSurfaceActionsVariants = cva(
  "flex shrink-0 items-center [&_button]:size-11! [&_button]:rounded-lg! [&_button]:text-foreground",
  {
    variants: {
      actionsStyle: {
        framed: "gap-1 [&_button]:border! [&_button]:border-input! [&_button]:bg-background! [&_button_svg]:size-4",
        plain: "gap-0 [&_button_svg]:size-5",
      },
    },
    defaultVariants: { actionsStyle: "framed" },
  },
);

/**
 * How every pushed surface names itself on a phone: a back arrow, then the thing
 * you are looking at — a chat, a project, a panel — in one title voice, in place
 * of the desktop breadcrumb trail that spends the whole line on ancestors a
 * phone has no room for. The name is rendered plainly rather than as a
 * breadcrumb page, whose own type styles would fight the title's.
 */
export function MobileSurfaceHeader({
  title,
  canEdit,
  onRename,
  onBack,
  backLabel = "Back",
  status,
  actions,
  renameRequest = 0,
  actionsStyle = "framed",
}: MobileSurfaceHeaderProps): ReactElement {
  // The rename field edits the stored title; only the shown name reads machine paths plainly.
  const { editing, start, inputProps } = useInlineRename({ value: title, onSubmit: onRename });

  useRenameRequest(renameRequest, canEdit, start);

  return (
    <header className="relative flex min-h-14 shrink-0 items-center gap-1 px-1 py-2">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={backLabel}
        onClick={onBack}
        className="size-11! shrink-0 text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
      >
        <ArrowLeft className="size-5" />
      </Button>
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {editing ? (
          <input
            {...inputProps}
            aria-label={`Rename ${displayPaths(title)}`}
            className={cn(INLINE_RENAME_INPUT_CLASS, MOBILE_SURFACE_TITLE_CLASS, "w-full min-w-0")}
          />
        ) : (
          <span
            className={cn(MOBILE_SURFACE_TITLE_CLASS, "min-w-0 truncate")}
            onDoubleClick={canEdit ? start : undefined}
          >
            {displayPaths(title)}
          </span>
        )}
        {status}
      </div>
      {actions ? <div className={mobileSurfaceActionsVariants({ actionsStyle })}>{actions}</div> : null}
    </header>
  );
}
