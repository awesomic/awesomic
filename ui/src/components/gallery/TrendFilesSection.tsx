import {
  Braces,
  ChevronRight,
  Database,
  FileCode2,
  File as FileIcon,
  Film,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  Info,
  type LucideIcon,
  Music,
  Palette,
  RefreshCw,
  Type,
} from "lucide-react";
import { useMemo } from "react";
import type { GalleryFileKind, GalleryFilesResponse } from "@/api/gallery";
import { Badge, Button, Card, Collapsible, CollapsibleContent, CollapsibleTrigger, Skeleton } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import {
  buildTrendFileTree,
  folderStartsOpen,
  formatTrendFileSize,
  summarizeTrendFiles,
  type TrendTreeFile,
  type TrendTreeFolder,
  trendFilesCountLabel,
  trendFileTypeLabel,
} from "@/lib/trend-file-tree";

/** Where the file list is. `unavailable`: the trend has no frozen copy, so there is nothing to list. */
export type TrendFilesState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "unavailable" }
  | { status: "ready"; response: GalleryFilesResponse };

const KIND_ICON: Record<GalleryFileKind, LucideIcon> = {
  html: FileCode2,
  style: Palette,
  script: Braces,
  image: ImageIcon,
  font: Type,
  video: Film,
  audio: Music,
  data: Database,
  other: FileIcon,
};

const ROW_CLASS = "flex h-8 min-w-0 items-center gap-2 rounded-md px-2 text-sm";
const SIZE_CLASS = "w-16 shrink-0 text-right text-xs tabular-nums text-muted-foreground";

function FileRow({ file, entryPath }: { file: TrendTreeFile; entryPath: string | null }) {
  const Icon = KIND_ICON[file.kind];
  const isEntry = entryPath !== null && file.path === entryPath;
  return (
    <li className={ROW_CLASS} data-trend-file={file.path} data-kind={file.kind}>
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-foreground" title={file.path}>
        {file.name}
      </span>
      {isEntry ? (
        <Badge variant="secondary" size="sm" className="shrink-0">
          Main page
        </Badge>
      ) : null}
      <span className="hidden w-12 shrink-0 text-right text-xs text-muted-foreground sm:inline">
        {trendFileTypeLabel(file)}
      </span>
      <span className={SIZE_CLASS}>{formatTrendFileSize(file.size)}</span>
    </li>
  );
}

function FolderRow({ folder, entryPath }: { folder: TrendTreeFolder; entryPath: string | null }) {
  return (
    <li data-trend-folder={folder.path}>
      <Collapsible defaultOpen={folderStartsOpen(folder)}>
        <CollapsibleTrigger
          className={cn(
            ROW_CLASS,
            "group/folder w-full text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          )}
        >
          <ChevronRight
            className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]/folder:rotate-90"
            aria-hidden="true"
          />
          <Folder
            className="size-4 shrink-0 text-muted-foreground group-data-[state=open]/folder:hidden"
            aria-hidden="true"
          />
          <FolderOpen
            className="hidden size-4 shrink-0 text-muted-foreground group-data-[state=open]/folder:block"
            aria-hidden="true"
          />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{folder.name}</span>
          <span className="shrink-0 text-xs text-muted-foreground">
            {trendFilesCountLabel({ count: folder.fileCount, truncated: false })}
          </span>
          <span className={SIZE_CLASS}>{formatTrendFileSize(folder.totalBytes)}</span>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <TreeLevel folder={folder} entryPath={entryPath} nested />
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function TreeLevel({
  folder,
  entryPath,
  nested = false,
}: {
  folder: TrendTreeFolder;
  entryPath: string | null;
  nested?: boolean;
}) {
  return (
    <ul className={cn("flex flex-col", nested && "ml-4 border-l border-border pl-1")}>
      {folder.folders.map((child) => (
        <FolderRow key={child.path} folder={child} entryPath={entryPath} />
      ))}
      {folder.files.map((file) => (
        <FileRow key={file.path} file={file} entryPath={entryPath} />
      ))}
    </ul>
  );
}

function SkeletonRows() {
  return (
    <div className="flex flex-col gap-1 px-2" aria-hidden="true" data-trend-files-loading>
      {["w-2/5", "w-1/2", "w-1/3", "w-3/5", "w-1/4"].map((width) => (
        <div key={width} className="flex h-8 items-center gap-2">
          <Skeleton className="size-4 shrink-0 rounded" />
          <Skeleton className={cn("h-3.5", width)} />
          <Skeleton className="ml-auto h-3 w-10" />
        </div>
      ))}
    </div>
  );
}

/** The header line under "What's inside": `24 files · 1.2 MB · Main page: index.html`. */
function summaryLine(response: GalleryFilesResponse): string {
  const summary = summarizeTrendFiles(response.files, {
    truncated: response.truncated,
    totalBytes: response.totalBytes,
  });
  const parts = [trendFilesCountLabel(summary), `${formatTrendFileSize(summary.bytes)}${summary.truncated ? "+" : ""}`];
  if (response.entryPath) parts.push(`Main page: ${response.entryPath}`);
  return parts.join(" · ");
}

export function TrendFilesSection({
  state,
  onRetry,
  className,
}: {
  state: TrendFilesState;
  onRetry?: () => void;
  className?: string;
}) {
  const response = state.status === "ready" ? state.response : null;
  const tree = useMemo(() => (response ? buildTrendFileTree(response.files) : null), [response]);
  const empty = state.status === "unavailable" || (response !== null && response.files.length === 0);

  return (
    <Card
      className={cn("w-full min-w-0 max-w-full gap-3 px-3 sm:px-4", className)}
      role="region"
      aria-labelledby="trend-files-heading"
      data-trend-files
    >
      <div className="flex min-w-0 flex-col gap-1 px-1 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
        <h2 id="trend-files-heading" className="font-heading text-base font-semibold text-foreground">
          What's inside
        </h2>
        {response && !empty ? (
          <p className="min-w-0 truncate text-xs text-muted-foreground" data-trend-files-summary>
            {summaryLine(response)}
          </p>
        ) : null}
      </div>

      {empty ? null : (
        <p className="flex items-start gap-2 rounded-md bg-muted px-3 py-2 text-xs leading-relaxed text-muted-foreground">
          <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>Remix copies these files into your own project. The code itself isn't shown publicly.</span>
        </p>
      )}

      {state.status === "loading" ? <SkeletonRows /> : null}

      {state.status === "error" ? (
        <div className="flex flex-wrap items-center justify-between gap-2 px-1 py-2" role="alert">
          <p className="text-sm text-muted-foreground">Couldn't load the file list.</p>
          {onRetry ? (
            <Button variant="outline" size="sm" onClick={onRetry}>
              <RefreshCw className="size-3.5" />
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}

      {empty ? (
        <p className="px-1 pb-1 text-sm text-muted-foreground">File list isn't available for this project.</p>
      ) : null}

      {tree && !empty ? (
        <div className="min-w-0">
          <TreeLevel folder={tree} entryPath={response?.entryPath ?? null} />
          {response?.truncated ? (
            <p className="flex h-8 items-center px-2 text-xs text-muted-foreground" data-trend-files-truncated>
              … and more files not listed here
            </p>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}
