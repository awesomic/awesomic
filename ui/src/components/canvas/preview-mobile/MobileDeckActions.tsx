import { Globe, RefreshCw } from "lucide-react";
import type { ReactElement } from "react";
import { PreviewCommentToggle } from "@/components/canvas/PreviewCommentToggle";
import { Button } from "@/components/ui";
import { PreviewExportActions, type PreviewExportActionsProps } from "@/pages/PreviewExportActions";
import { usePreviewStore } from "@/stores/preview-store";
import { MobileDeckShareAction } from "./MobileDeckShareAction";

interface MobileDeckActionsProps {
  /** The same export props the desktop toolbar renders, unchanged. */
  exportProps: PreviewExportActionsProps;
  taskId: string;
  artifactVersion: number;
  projectId: string | null;
  shareUrl: string | null;
  shareTitle: string;
  onPublish: () => void;
}

/**
 * The deck's actions on a phone: the desktop toolbar's set, in the overlay
 * header, at 44px.
 *
 * Two of these were unreachable from a phone before, because the fullscreen
 * overlay's own strip carries neither: Export and Publish. Fullscreen is absent
 * because this IS fullscreen. Share is the one substitution — the desktop
 * popover renders below the preview layer, so on a phone it would open
 * invisibly, and the OS sheet is what "send me the deck" means there. Edit is
 * left out: its toolbar lives in the chat column under this overlay, so on a
 * phone it would switch on with nothing to edit with.
 *
 * Read-only is a composition rule, not a disabled state: the row simply gets
 * fewer children and re-centres on them, instead of showing greyed ghosts of
 * things the reader cannot do.
 */
export function MobileDeckActions({
  exportProps,
  taskId,
  artifactVersion,
  projectId,
  shareUrl,
  shareTitle,
  onPublish,
}: MobileDeckActionsProps): ReactElement {
  const triggerRefresh = usePreviewStore((s) => s.triggerRefresh);
  const readOnly = exportProps.viewingHistory || exportProps.viewingArchivedSession;
  return (
    <>
      {!readOnly && (
        <PreviewCommentToggle threadId={taskId} artifactVersion={artifactVersion} labelHideClassName="hidden" />
      )}
      <PreviewExportActions {...exportProps} />
      {projectId && !readOnly && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Publish preview"
          className="text-sidebar-foreground"
          onClick={onPublish}
        >
          <Globe aria-hidden />
        </Button>
      )}
      <MobileDeckShareAction shareUrl={shareUrl} title={shareTitle} />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Reload preview"
        className="text-sidebar-foreground"
        onClick={() => triggerRefresh()}
      >
        <RefreshCw aria-hidden />
      </Button>
    </>
  );
}
