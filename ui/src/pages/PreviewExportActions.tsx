import { ChevronDown, Download, LoaderCircle, RotateCcw } from "lucide-react";
import type { ReactElement } from "react";
import { buildFileDownloadUrl } from "@/api/cwd-files";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui";
import type { PreviewNavigation } from "@/lib/preview-navigation";
import { cn } from "@/lib/utils";
import { usePresentationExport } from "./PresentationExportAction";
import { buildPresentationExportSourceKey, buildPreviewDownloads, type PreviewDownload } from "./preview-export-source";

export interface PreviewExportActionsProps {
  sessionId: string | null;
  navigation: PreviewNavigation | null;
  activeBundleRoot: string;
  /** The file the preview shows; Download offers it first. */
  shownPath: string | null;
  downloads: readonly PreviewDownload[];
  latestFileWriteSeq: number;
  runSettledSeq: number;
  fallbackFilename: string;
  generating: boolean;
  reorderSaving: boolean;
  viewingHistory: boolean;
  viewingArchivedSession: boolean;
  onAccessLoss: (error: unknown) => boolean;
}

const BUTTON_CLASS = "text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground";

function fileName(path: string): string {
  return path.split("/").pop() ?? path;
}

/** One Download control for the file and bundle shown in preview: a plain button for one option, a menu for several. */
export function PreviewExportActions(props: PreviewExportActionsProps): ReactElement | null {
  const sessionId = props.sessionId;
  const slide = props.navigation?.kind === "slide" ? props.navigation : null;
  const pptx = usePresentationExport({
    sessionId,
    bundleRoot: slide?.bundleRoot ?? "",
    activeBundleRoot: props.activeBundleRoot,
    orderedPaths: slide?.entries.map((entry) => entry.path) ?? [],
    sourceKey: buildPresentationExportSourceKey(
      sessionId,
      props.navigation,
      props.latestFileWriteSeq,
      props.runSettledSeq,
    ),
    fallbackFilename: props.fallbackFilename,
    generating: props.generating,
    reorderSaving: props.reorderSaving,
    viewingHistory: props.viewingHistory,
    viewingArchivedSession: props.viewingArchivedSession,
    onAccessLoss: props.onAccessLoss,
  });
  const files = sessionId
    ? buildPreviewDownloads({
        shownPath: props.shownPath,
        viewingHistory: props.viewingHistory,
        downloads: props.downloads,
      })
    : [];
  const optionCount = files.length + (pptx.available ? 1 : 0);
  if (!sessionId || optionCount === 0) return null;

  const pptxIcon =
    pptx.state.kind === "loading" ? (
      <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
    ) : pptx.state.kind === "retry" ? (
      <RotateCcw className="size-3.5" aria-hidden="true" />
    ) : (
      <Download className="size-3.5" aria-hidden="true" />
    );

  if (optionCount === 1) {
    const only = pptx.available ? null : files[0];
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          {only ? (
            <Button asChild variant="ghost" size="icon-sm" className={cn("size-7!", BUTTON_CLASS)}>
              <a
                href={buildFileDownloadUrl(sessionId, only.path)}
                download={fileName(only.path)}
                aria-label={`Download ${only.path}`}
              >
                <Download className="size-3.5" aria-hidden="true" />
              </a>
            </Button>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={pptx.label}
              disabled={pptx.disabled}
              onClick={() => void pptx.run()}
              className={cn("size-7!", BUTTON_CLASS)}
            >
              {pptxIcon}
            </Button>
          )}
        </TooltipTrigger>
        <TooltipContent>{only ? "Download" : pptx.label}</TooltipContent>
      </Tooltip>
    );
  }

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Download files from ${props.activeBundleRoot || "this artifact"}`}
              className={cn("h-7! w-auto! gap-0.5 px-1.5!", BUTTON_CLASS)}
            >
              {pptxIcon}
              <ChevronDown className="size-3 opacity-60" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>Download</TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        collisionPadding={8}
        // z-[70]: the phone deck header renders this menu inside the fullscreen preview layer (z-[60]).
        className="z-[70] w-auto min-w-56 max-w-[min(20rem,calc(100vw-1rem))]"
      >
        {pptx.available && (
          <DropdownMenuItem disabled={pptx.disabled} onSelect={() => void pptx.run()}>
            {pptx.state.kind === "idle" || pptx.state.kind === "success" ? "PowerPoint (.pptx)" : pptx.label}
          </DropdownMenuItem>
        )}
        {files.map((download) => {
          const name = download.label?.trim() || fileName(download.path);
          return (
            <DropdownMenuItem key={download.path} asChild>
              <a href={buildFileDownloadUrl(sessionId, download.path)} download={fileName(download.path)} title={name}>
                <span className="truncate">{name}</span>
              </a>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
