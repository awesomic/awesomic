import { Globe, Maximize2 } from "lucide-react";
import type { ReactElement, ReactNode, RefObject } from "react";
import { PreviewCommentToggle } from "@/components/canvas/PreviewCommentToggle";
import { PreviewEditToggle } from "@/components/canvas/PreviewEditToggle";
import { OpenInTabIcon } from "@/components/icons";
import { Button, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { PreviewExportActions, type PreviewExportActionsProps } from "./PreviewExportActions";

interface PreviewPanelActionsProps {
  isHtmlPreview: boolean;
  /** The preview takes comments: an HTML page or a Markdown document. Edit and Publish stay HTML-only. */
  commentable: boolean;
  /** Comment and edit work from the chat column, so a full-view tab, which hides it, offers neither. */
  canAnnotate: boolean;
  taskId: string;
  artifactVersion: number;
  activePreviewPath: string | null;
  projectId: string | null;
  /** The same export props the phone's fullscreen header renders. */
  exportProps: PreviewExportActionsProps;
  onPublish: () => void;
  shareControl: ReactNode;
  fullscreenTriggerRef: RefObject<HTMLButtonElement | null>;
  fullscreenDisabled: boolean;
  /** Null where the view is fullscreen already: it opened as a tab of its own. */
  onOpenFullscreen: (() => void) | null;
  /** Expands the preview into its own Studio tab; omitted where there is no tab strip. */
  onOpenInTab?: () => void;
  /** The agent is working in this chat: entering edit mode would race its writes to the page. */
  agentBusy: boolean;
  /** This page instance's id; the edit session it starts is saved by it alone. */
  editOwnerId: string;
}

/** The split preview toolbar's actions: comment, edit, download, publish, share, open in new tab, fullscreen. */
export function PreviewPanelActions({
  isHtmlPreview,
  commentable,
  canAnnotate,
  taskId,
  artifactVersion,
  activePreviewPath,
  projectId,
  exportProps,
  onPublish,
  shareControl,
  fullscreenTriggerRef,
  fullscreenDisabled,
  onOpenFullscreen,
  onOpenInTab,
  agentBusy,
  editOwnerId,
}: PreviewPanelActionsProps): ReactElement {
  const readOnly = exportProps.viewingHistory || exportProps.viewingArchivedSession;
  // The "Comment mode" label is the LAST thing to drop when the toolbar narrows:
  // arrows go first (handled in the slide switcher). With a slide switcher present
  // the row is busier, so the label gives way sooner; without one it stays almost
  // to the panel edge.
  // Phones never have room for the labels next to a viewport switch and a share
  // control, so the toggles stay icons there regardless of the container query.
  const commentLabelHideClass = `phone:hidden ${exportProps.navigation ? "@max-[460px]/toolbar:hidden" : "@max-[390px]/toolbar:hidden"}`;
  return (
    <>
      {commentable && canAnnotate && (
        <PreviewCommentToggle
          threadId={taskId}
          artifactVersion={artifactVersion}
          labelHideClassName={commentLabelHideClass}
          disabled={readOnly}
        />
      )}
      {isHtmlPreview && canAnnotate && (
        <PreviewEditToggle
          threadId={taskId}
          path={activePreviewPath ?? ""}
          ownerId={editOwnerId}
          labelHideClassName={commentLabelHideClass}
          disabled={readOnly}
          enterBlockedReason={agentBusy ? "Editing is available when the agent finishes." : null}
        />
      )}
      {/* Download / Publish / Share / Fullscreen — grouped icon cluster with chat-nav spacing. */}
      <div className="flex items-center gap-1">
        <PreviewExportActions {...exportProps} />
        {isHtmlPreview && projectId && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Publish preview"
                className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                onClick={onPublish}
              >
                <Globe className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Publish preview</TooltipContent>
          </Tooltip>
        )}
        {shareControl}
        {onOpenInTab && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Open preview in new tab"
                disabled={fullscreenDisabled}
                onClick={onOpenInTab}
                className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              >
                <OpenInTabIcon className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Open in new tab</TooltipContent>
          </Tooltip>
        )}
        {onOpenFullscreen && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                ref={fullscreenTriggerRef}
                variant="ghost"
                size="icon-sm"
                aria-label="Open preview in fullscreen"
                disabled={fullscreenDisabled}
                onClick={onOpenFullscreen}
                className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              >
                <Maximize2 className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Open in fullscreen</TooltipContent>
          </Tooltip>
        )}
      </div>
    </>
  );
}
