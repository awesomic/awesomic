import {
  ArrowLeft,
  Download,
  Film,
  Keyboard,
  Loader2,
  MoreHorizontal,
  Pencil,
  Sparkles,
  TriangleAlert,
} from "lucide-react";
import type { ReactNode } from "react";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui";
import { EditableProjectTitle } from "@/components/video-studio/EditableProjectTitle";
import { VideoStudioTitleRow } from "@/components/video-studio/editor/VideoStudioTitleRow";
import type { ExportFlowSummary, ExportGateResult } from "@/pages/video-studio-page-utils";

export interface VideoStudioHeaderProps {
  title: string;
  platform: string;
  durationSeconds: number;
  exporting: boolean;
  exportGate: ExportGateResult;
  exportFlow: ExportFlowSummary;
  finalVideoUrl: string | null;
  downloadFileName: string;
  exportStale: boolean;
  saveError?: boolean;
  graphConflictRevision?: number | null;
  reloadingConflict?: boolean;
  onExport: () => void;
  onBack?: (() => void) | undefined;
  onRenameTitle?: (next: string) => void;
  onShowShortcuts?: () => void;
  onOpenAgentStoryboard?: (() => void) | undefined;
  onOpenEditor?: (() => void) | undefined;
  onReloadConflict?: () => void;
  agentCanvasAction?: ReactNode;
}

// One bordered family for both header badges: `.cn-badge` gives every variant the same
// h-5/px-2/1px-border box, and outline, warning and success all paint that border — so a
// state change re-tints the pill without moving it or dropping its outline.
const EXPORT_FLOW_VARIANT = {
  warning: "warning",
  success: "success",
  neutral: "outline",
} as const;

export function VideoStudioHeader({
  title,
  platform,
  durationSeconds,
  exporting,
  exportGate,
  exportFlow,
  finalVideoUrl,
  downloadFileName,
  exportStale,
  saveError = false,
  graphConflictRevision = null,
  reloadingConflict = false,
  onExport,
  onBack,
  onRenameTitle,
  onShowShortcuts,
  onOpenAgentStoryboard,
  onOpenEditor,
  onReloadConflict,
  agentCanvasAction,
}: VideoStudioHeaderProps) {
  const exportButtonText = exporting ? "Exporting…" : finalVideoUrl && exportStale ? "Re-export" : "Export";
  const downloadLabel = exportStale ? "Download previous final" : "Download";
  const hasOverflow = Boolean(onOpenEditor || onShowShortcuts);

  return (
    <TooltipProvider delayDuration={150}>
      <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border bg-background px-4 py-2.5">
        <VideoStudioTitleRow
          platform={platform}
          durationSeconds={durationSeconds}
          leading={
            onBack ? (
              <Button variant="ghost" size="icon-sm" onClick={onBack} aria-label="Back" className="shrink-0">
                <ArrowLeft className="size-4" />
              </Button>
            ) : null
          }
          title={
            onRenameTitle ? (
              <EditableProjectTitle
                value={title}
                onSave={onRenameTitle}
                // `shrink` undoes the Button's own base `shrink-0` (tailwind-merge drops it):
                // without it the title keeps its full width and slides under the badges.
                className="-ml-2 min-w-0 shrink text-foreground"
                ariaLabel="Rename video project"
                tooltipWhenTruncated
              />
            ) : (
              <h1 className="min-w-0 truncate text-sm font-semibold text-foreground">{title}</h1>
            )
          }
          status={
            /* flex, not the default block: an inline-flex Badge in a block box lands on
               the text baseline and sits ~2px below the format badge beside it. */
            <div role="status" aria-live="polite" className="flex shrink-0 items-center">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Badge variant={EXPORT_FLOW_VARIANT[exportFlow.tone]} className="cursor-help">
                    {exportFlow.state === "exported_stale" && <TriangleAlert className="size-3" />}
                    {exportFlow.label}
                  </Badge>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="max-w-64">
                  {exportFlow.helper}
                </TooltipContent>
              </Tooltip>
            </div>
          }
        />

        <div className="flex shrink-0 items-center gap-2">
          {graphConflictRevision !== null && onReloadConflict ? (
            // Not an alert: the canvas strip already announces the conflict.
            <div className="flex items-center gap-2">
              <Badge variant="warning">
                <TriangleAlert className="size-3" />
                Canvas changed elsewhere
              </Badge>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={onReloadConflict}
                disabled={reloadingConflict}
                title={`The server canvas is at revision ${graphConflictRevision}. Reloading discards unsaved local edits.`}
              >
                {reloadingConflict ? <Loader2 className="size-3 animate-spin" /> : null}
                Reload canvas
              </Button>
            </div>
          ) : saveError ? (
            <Badge
              variant="warning"
              role="status"
              title="Your latest change hasn't saved. Keep editing — it retries automatically."
            >
              <TriangleAlert className="size-3" />
              Unsaved
            </Badge>
          ) : null}

          {onOpenAgentStoryboard && (
            <Button size="sm" variant="outline" onClick={onOpenAgentStoryboard}>
              <Sparkles className="size-3.5" />
              AI Storyboard
            </Button>
          )}

          {agentCanvasAction}

          <span title={exportGate.disabledReason ?? undefined} className="inline-flex">
            <Button
              size="sm"
              disabled={!exportGate.canExport || exporting}
              onClick={onExport}
              aria-disabled={!exportGate.canExport || exporting}
              aria-describedby={exportGate.disabledReason ? "export-disabled-reason" : undefined}
            >
              {exporting ? <Loader2 className="size-3 animate-spin" /> : <Film className="size-3.5" />}
              {exportButtonText}
            </Button>
          </span>

          {finalVideoUrl && (
            <Button asChild size="sm" variant="outline">
              <a href={finalVideoUrl} download={downloadFileName}>
                <Download className="size-3.5" />
                {downloadLabel}
              </a>
            </Button>
          )}

          {hasOverflow && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label="More video project actions">
                  <MoreHorizontal className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              {/* `.cn-dropdown-menu-content` pins min-w-32 at (0,2,0), so a plain
                  min-w-48 loses and "Keyboard shortcuts" wraps onto two lines. */}
              <DropdownMenuContent align="end" className="min-w-48!">
                {onOpenEditor && (
                  <DropdownMenuItem onSelect={onOpenEditor}>
                    <Pencil />
                    Open editor
                  </DropdownMenuItem>
                )}
                {onShowShortcuts && (
                  <DropdownMenuItem onSelect={onShowShortcuts}>
                    <Keyboard />
                    Keyboard shortcuts
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {exportGate.disabledReason && (
            <span id="export-disabled-reason" className="sr-only">
              {exportGate.disabledReason}
            </span>
          )}
        </div>
      </header>
    </TooltipProvider>
  );
}
