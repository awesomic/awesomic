import { ChevronRight, File, Folder } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { getProjectStorageUsage, type ProjectStorageUsage } from "@/api/project-storage";
import { ArrowPathIcon } from "@/components/icons";
import { Button, Progress, Separator, Skeleton, Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui";
import { formatBytes } from "@/lib/imports-helpers";
import { relativeTimeVerbose } from "@/lib/relative-time";
import { cn } from "@/lib/utils";
import { useFilesNavStore } from "@/stores/files-nav-store";
import {
  fileCountLabel,
  type StorageDiskSummary,
  type StorageRow,
  type StorageRowTarget,
  storageDiskSummary,
  storageFolderRows,
  storageIgnoredRows,
  storageKindRows,
  storageLargestFileRows,
} from "./project-storage-rows";

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; usage: ProjectStorageUsage };

/** Project settings: how much space the project takes on its computer and in Files, and where. */
export function ProjectStorageSection({ projectId }: { projectId: string | undefined }) {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  // One request at a time: a retry or a project switch cancels the one before,
  // so an older answer can never replace a newer project's numbers.
  const requestRef = useRef<AbortController | null>(null);

  const load = useCallback(() => {
    requestRef.current?.abort();
    if (!projectId) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setState({ status: "loading" });
    getProjectStorageUsage(projectId, { signal: controller.signal })
      .then((usage) => {
        if (!controller.signal.aborted) setState({ status: "ready", usage });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({ status: "error", message: error instanceof Error ? error.message : "unknown" });
      });
  }, [projectId]);

  useEffect(() => {
    load();
    return () => requestRef.current?.abort();
  }, [load]);

  return (
    <section className="space-y-4" aria-label="Storage">
      <div>
        <h2 className="text-sm font-medium text-foreground">Storage</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          How much space this project uses, and where. Select a folder or file to open it in Files.
        </p>
      </div>

      {state.status === "loading" && <Skeleton className="h-40 w-full rounded-lg" />}

      {state.status === "error" && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border p-4">
          <p className="text-sm text-muted-foreground">Couldn't load storage usage: {state.message}</p>
          <Button type="button" variant="outline" size="sm" className="font-normal!" onClick={() => load()}>
            <ArrowPathIcon className="size-3.5" />
            Retry
          </Button>
        </div>
      )}

      {state.status === "ready" && projectId && <StorageUsageCard projectId={projectId} usage={state.usage} />}
    </section>
  );
}

/** Opens a storage row's folder or file in this project's Files tab. */
function useOpenInFiles(projectId: string): (target: StorageRowTarget) => void {
  const navigate = useNavigate();
  const bindProject = useFilesNavStore((s) => s.bindProject);
  const navigateToVirtualPath = useFilesNavStore((s) => s.navigateToVirtualPath);
  const focusFile = useFilesNavStore((s) => s.focusFile);
  return useCallback(
    (target: StorageRowTarget) => {
      bindProject(projectId);
      navigateToVirtualPath(projectId, target.folderId, target.kind === "file" ? target.virtualPath : []);
      if (target.kind === "file") focusFile(projectId, target.fileId);
      navigate(`/projects/${projectId}/files`);
    },
    [bindProject, focusFile, navigate, navigateToVirtualPath, projectId],
  );
}

function StorageUsageCard({ projectId, usage }: { projectId: string; usage: ProjectStorageUsage }) {
  const disk = storageDiskSummary(usage);
  return (
    <div className="rounded-lg border border-border">
      <div className="p-4">{disk ? <DiskSummary disk={disk} usage={usage} /> : <FilesOnlySummary usage={usage} />}</div>
      {disk && disk.outsideFilesBytes > 0 && (
        <>
          <Separator />
          <div className="p-4">
            <OutsideFiles usage={usage} outsideFilesBytes={disk.outsideFilesBytes} />
          </div>
        </>
      )}
      <Separator />
      <div className="p-4">
        <InFiles projectId={projectId} usage={usage} />
      </div>
    </div>
  );
}

/**
 * The honest headline: everything on the project computer's disk, split into
 * what Files holds and what the project's ignore list keeps out of Files.
 */
function DiskSummary({ disk, usage }: { disk: StorageDiskSummary; usage: ProjectStorageUsage }) {
  return (
    <div className="space-y-3">
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-2xl font-medium text-foreground tabular-nums">
          {formatBytes(disk.usedBytes)}
          {disk.capacityBytes !== null && (
            <span className="text-sm font-normal text-muted-foreground"> of {formatCapacity(disk.capacityBytes)}</span>
          )}
        </p>
        {disk.capacityPercent !== null && (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {formatPercent(disk.capacityPercent)} full
          </span>
        )}
      </div>
      {/* A few MB on a 1 TB disk is a hairline, not nothing: min-w-1 keeps it visible. */}
      <div className="flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full bg-muted" aria-hidden="true">
        {disk.filesPercent > 0 && (
          <div className="h-full min-w-1 bg-primary" style={{ width: `${disk.filesPercent}%` }} />
        )}
        {disk.outsideFilesPercent > 0 && (
          <div className="h-full min-w-1 bg-muted-foreground/40" style={{ width: `${disk.outsideFilesPercent}%` }} />
        )}
      </div>
      <dl className="grid grid-cols-2 gap-3 text-sm">
        <LegendItem swatch="bg-primary" label="In Files" value={formatBytes(usage.totalBytes)} />
        <LegendItem
          swatch="bg-muted-foreground/40"
          label="Not in Files"
          value={disk.outsideFilesBytes > 0 ? `about ${formatBytes(disk.outsideFilesBytes)}` : "None"}
        />
      </dl>
      <p className="text-xs text-muted-foreground">
        Everything on the project computer, measured {relativeTimeVerbose(disk.measuredAt)}.
      </p>
    </div>
  );
}

function LegendItem({ swatch, label, value }: { swatch: string; label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <span className={cn("size-2 shrink-0 rounded-full", swatch)} aria-hidden="true" />
        {label}
      </dt>
      <dd className="mt-0.5 font-medium text-foreground tabular-nums">{value}</dd>
    </div>
  );
}

/** Before the project computer reports its disk, only Files is known; say so instead of passing it off as the total. */
function FilesOnlySummary({ usage }: { usage: ProjectStorageUsage }) {
  return (
    <div className="space-y-1">
      <p className="text-2xl font-medium text-foreground tabular-nums">{formatBytes(usage.totalBytes)}</p>
      <p className="text-xs text-muted-foreground">
        In Files only. The project computer's full total appears here after an agent next runs in this project.
      </p>
    </div>
  );
}

/**
 * What the ignore list keeps out of Files, entry by entry once measured. These
 * paths are not in Files, so the rows open nothing.
 */
function OutsideFiles({ usage, outsideFilesBytes }: { usage: ProjectStorageUsage; outsideFilesBytes: number }) {
  const rows = storageIgnoredRows(usage);
  const measuredAt = usage.disk?.ignored?.measuredAt;
  return (
    <section className="space-y-3" aria-label="Not in Files">
      <SectionHeading title="Not in Files" value={`about ${formatBytes(outsideFilesBytes)}`} />
      <p className="text-xs text-muted-foreground">
        Mostly paths the ignore list in <code className="font-mono">somic.runtime.json</code> keeps out of Files, plus a
        little system space. Agents still use them; Files just doesn't show them.
      </p>
      {rows.length > 0 && measuredAt ? (
        <>
          <StorageRows rows={rows} monospace />
          <p className="text-xs text-muted-foreground">
            Measured {relativeTimeVerbose(measuredAt)}. A path ignored after it reached Files may still have an older
            copy there.
          </p>
        </>
      ) : measuredAt ? (
        <p className="text-xs text-muted-foreground">
          Measured {relativeTimeVerbose(measuredAt)}: no ignore entry holds any space right now.
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">A size for each entry appears after the next measurement.</p>
      )}
    </section>
  );
}

const FILES_VIEWS = ["folders", "largest", "types"] as const;
type FilesView = (typeof FILES_VIEWS)[number];

function isFilesView(value: string): value is FilesView {
  return (FILES_VIEWS as readonly string[]).includes(value);
}

/** What Files holds, one view at a time so the card stays short on a phone. */
function InFiles({ projectId, usage }: { projectId: string; usage: ProjectStorageUsage }) {
  const openInFiles = useOpenInFiles(projectId);
  const [view, setView] = useState<FilesView>("folders");
  const versionNote =
    usage.versionCount > 0
      ? `Plus ${formatBytes(usage.versionHistoryBytes)} in ${usage.versionCount.toLocaleString("en-US")} earlier ${
          usage.versionCount === 1 ? "version" : "versions"
        }, kept in file history.`
      : null;
  const largest = storageLargestFileRows(usage);

  return (
    <section className="space-y-3" aria-label="In Files">
      <SectionHeading
        title="In Files"
        value={`${formatBytes(usage.totalBytes)} · ${fileCountLabel(usage.fileCount)}`}
      />
      {versionNote && <p className="text-xs text-muted-foreground">{versionNote}</p>}
      {usage.fileCount === 0 ? (
        <p className="text-sm text-muted-foreground">No files yet. Uploads and files agents make show up here.</p>
      ) : (
        <Tabs
          value={view}
          onValueChange={(next) => {
            if (isFilesView(next)) setView(next);
          }}
        >
          <TabsList className="w-full">
            <TabsTrigger value="folders">Folders</TabsTrigger>
            {largest.length > 0 && <TabsTrigger value="largest">Largest files</TabsTrigger>}
            <TabsTrigger value="types">Types</TabsTrigger>
          </TabsList>
          <TabsContent value="folders" className="space-y-2">
            <StorageRows rows={storageFolderRows(usage)} onOpen={openInFiles} />
          </TabsContent>
          <TabsContent value="largest">
            <StorageRows rows={largest} onOpen={openInFiles} />
          </TabsContent>
          <TabsContent value="types">
            <StorageRows rows={storageKindRows(usage)} />
          </TabsContent>
        </Tabs>
      )}
    </section>
  );
}

function SectionHeading({ title, value }: { title: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <h3 className="text-sm font-medium text-foreground">{title}</h3>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{value}</span>
    </div>
  );
}

/** Under 1% still reads as used, not as an empty disk. */
function formatPercent(percent: number): string {
  return percent > 0 && percent < 1 ? "under 1%" : `${Math.round(percent)}%`;
}

/** "1 TB", not "1.0 TB": a disk size reads as a round number. */
function formatCapacity(bytes: number): string {
  return formatBytes(bytes).replace(/\.0 /, " ");
}

/** A list of sized rows; with `onOpen`, a row that has a place in Files is a button that opens it there. */
function StorageRows({
  rows,
  onOpen,
  monospace = false,
}: {
  rows: StorageRow[];
  onOpen?: (target: StorageRowTarget) => void;
  monospace?: boolean;
}) {
  if (rows.length === 0) return null;
  return (
    <ul className="-mx-2">
      {rows.map((row) => {
        const target = row.target;
        const content = (
          <StorageRowContent
            row={row}
            withIcon={Boolean(onOpen)}
            openable={Boolean(onOpen && target)}
            monospace={monospace}
          />
        );
        return (
          <li key={row.key}>
            {onOpen && target ? (
              <Button
                type="button"
                variant="ghost"
                className="group block h-auto w-full px-2 py-2 text-left font-normal"
                onClick={() => onOpen(target)}
                aria-label={`Open ${row.label} in Files, ${formatBytes(row.bytes)}`}
              >
                {content}
              </Button>
            ) : (
              <div className="px-2 py-2">{content}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function StorageRowContent({
  row,
  withIcon,
  openable,
  monospace,
}: {
  row: StorageRow;
  withIcon: boolean;
  openable: boolean;
  monospace: boolean;
}) {
  const RowIcon = row.target?.kind === "file" ? File : Folder;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="flex min-w-0 items-center gap-2">
          {withIcon && <RowIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
          <span className={cn("min-w-0 truncate text-foreground", monospace && "font-mono text-xs")} title={row.label}>
            {row.label}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums">
          {formatBytes(row.bytes)}
          {row.target?.kind !== "file" && row.fileCount > 0 && (
            <span className="hidden sm:inline"> · {fileCountLabel(row.fileCount)}</span>
          )}
          {openable && (
            <ChevronRight className="size-3.5 transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
          )}
        </span>
      </div>
      <Progress value={row.percent} className="h-1" aria-hidden="true" />
    </div>
  );
}
