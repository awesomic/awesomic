import { Pencil } from "lucide-react";
import type { ReactElement } from "react";
import { Toggle, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { useCommentStore } from "@/stores/comment-store";
import { useEditStore } from "@/stores/edit-store";

interface PreviewEditToggleProps {
  /** Task id whose preview is being edited — keys edit-mode (mirrors threadId). */
  threadId: string;
  /** Artifact file path being edited — drives echo-suppression in HtmlPreview. */
  path: string;
  /** The page instance this toggle lives in; it owns (saves) the session it starts. */
  ownerId: string;
  /** Container-query class that hides the label when the toolbar is narrow. */
  labelHideClassName?: string;
  /** Disabled while a historical version is pinned (edits apply to the latest). */
  disabled?: boolean;
  /**
   * Why edit mode can't be entered right now (the agent is working on the
   * page). Turning edit mode *off* always stays possible.
   */
  enterBlockedReason?: string | null;
}

/**
 * Edit-mode control (HTML previews only) — a Mira Toggle sized to match the
 * sibling comment toggle. Mutually exclusive with comment-mode: both replace the
 * chat column, so entering edit-mode exits comment-mode (the reverse is enforced
 * in `AgentV2Page`).
 */
export function PreviewEditToggle({
  threadId,
  path,
  ownerId,
  labelHideClassName,
  disabled = false,
  enterBlockedReason = null,
}: PreviewEditToggleProps): ReactElement {
  const isEditMode = useEditStore((s) => s.editModeTaskId === threadId);
  const setEditMode = useEditStore((s) => s.setEditMode);
  const setCommentMode = useCommentStore((s) => s.setCommentMode);

  // A blocked toggle stays focusable (aria-disabled, not disabled) so keyboard
  // and screen-reader users reach the tooltip that says why.
  const blocked = !isEditMode && enterBlockedReason !== null;
  const toggle = (
    <Toggle
      variant="outline"
      size="sm"
      pressed={isEditMode}
      disabled={disabled}
      aria-disabled={blocked || undefined}
      onPressedChange={(on) => {
        if (blocked) return;
        if (on) setCommentMode(false);
        setEditMode(on, threadId, path, ownerId);
      }}
      aria-label={isEditMode ? "Edit: on" : "Edit: off"}
      className="h-7! gap-1.5 px-2 font-normal! text-muted-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50 data-[state=on]:bg-muted! data-[state=on]:text-foreground!"
    >
      <Pencil className="size-3.5 shrink-0" />
      <span className={cn("text-xs font-normal!", labelHideClassName)}>{isEditMode ? "Edit: on" : "Edit: off"}</span>
    </Toggle>
  );
  if (!blocked) return toggle;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{toggle}</TooltipTrigger>
      <TooltipContent side="bottom">{enterBlockedReason}</TooltipContent>
    </Tooltip>
  );
}
