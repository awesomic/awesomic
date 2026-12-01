import { useState } from "react";
import { type FigmaFrameSummary, type ProjectFile, refreshFigmaFile } from "@/api/files";
import { ArrowPathIcon } from "@/components/icons";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";

export interface FigmaFileTileProps {
  file: ProjectFile;
  className?: string;
}

interface FigmaMetadata {
  source?: string;
  file_key?: string;
  thumbnail_url?: string | null;
  frame_count?: number | null;
  frames?: FigmaFrameSummary[];
}

function readFigmaMetadata(file: ProjectFile): FigmaMetadata | null {
  const md = file.metadata as Record<string, unknown> | null;
  if (!md || typeof md !== "object") return null;
  if (md.source !== "figma") return null;
  return md as FigmaMetadata;
}

/**
 * Fallback summary tile for a Figma file row whose individual frames aren't
 * virtualised into per-frame canvas tiles (e.g. oembed-only attaches with
 * empty `metadata.frames`). Renders header + Refresh action + a static grid
 * of frame names — pure visual reference, no click-to-pin. The agent picks
 * which frame to use from the user's chat brief via figma_list_frames +
 * figma_export_frame.
 *
 * Pin-into-chat affordance was dropped 2026-05-17 because the chat zone is
 * being rebuilt and that flow no longer fits.
 */
export function FigmaFileTile({ file, className }: FigmaFileTileProps) {
  const md = readFigmaMetadata(file);
  const [overrideFrames, setOverrideFrames] = useState<FigmaFrameSummary[] | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  if (!md) return null;
  const cachedFrames: FigmaFrameSummary[] = Array.isArray(md.frames) ? md.frames : [];
  const frames = overrideFrames ?? cachedFrames;

  const handleRefresh = async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    setRefreshError(null);
    try {
      const res = await refreshFigmaFile(file.projectId, file.id);
      setOverrideFrames(res.frames);
    } catch (err) {
      setRefreshError(err instanceof Error ? err.message : "Refresh failed");
    } finally {
      setIsRefreshing(false);
    }
  };

  return (
    <div
      className={cn("flex h-full w-full flex-col overflow-hidden rounded-md border border-border bg-muted", className)}
    >
      <div className="flex items-center gap-2 border-b border-border bg-card px-3 py-2">
        {/* Figma brand orange: https://www.figma.com/using-the-figma-brand/ */}
        <div
          className="flex size-6 items-center justify-center rounded-sm text-xs font-bold text-white"
          style={{ backgroundColor: "#F24E1E" }}
        >
          F
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-xs font-medium text-foreground">{file.name}</span>
          <span className="truncate text-xs text-muted-foreground">
            {refreshError
              ? refreshError
              : frames.length > 0
                ? `${frames.length} frame${frames.length === 1 ? "" : "s"}`
                : "No frames cached"}
          </span>
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void handleRefresh();
              }}
              onPointerDown={(e) => e.stopPropagation()}
              disabled={isRefreshing}
              className={cn(
                "inline-flex h-7 items-center gap-1 rounded-sm border border-border bg-muted px-2 text-xs font-medium text-muted-foreground transition-colors",
                "hover:border-border-accent hover:bg-muted/50 hover:text-foreground",
                "disabled:cursor-not-allowed disabled:opacity-50",
              )}
            >
              <ArrowPathIcon className={cn("size-3", isRefreshing && "animate-spin")} />
              {isRefreshing ? "Refreshing..." : "Refresh"}
            </button>
          </TooltipTrigger>
          <TooltipContent>Refresh frames from Figma</TooltipContent>
        </Tooltip>
      </div>

      {frames.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-4 text-center text-xs text-muted-foreground">
          No frames cached. Refresh from Figma to populate.
        </div>
      ) : (
        <div className="grid flex-1 grid-cols-2 gap-2 overflow-auto p-3 sm:grid-cols-3 md:grid-cols-4">
          {frames.map((frame) => (
            <div
              key={frame.id}
              className="flex flex-col gap-1 overflow-hidden rounded-sm border border-border bg-card p-2 text-left"
              title={frame.path}
            >
              <div className="flex aspect-video items-center justify-center rounded-xs bg-muted text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Frame
              </div>
              <span className="truncate text-xs text-foreground">{frame.name}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
