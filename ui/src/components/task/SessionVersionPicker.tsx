import { ChevronDown } from "lucide-react";
import { type ReactElement, useEffect, useState } from "react";
import { type FileVersion, listFileVersions, type PreviewVersionSource } from "@/api/file-versions";
import { resolveProjectPath } from "@/lib/project-path-resolver";
import { cn } from "../../lib/utils";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui";
import { formatRelativeShort } from "./session-version-picker-helpers";

interface SessionVersionPickerProps {
  /** Project the previewed artifact lives in. */
  projectId: string | null;
  /** Workspace-relative path of the previewed file (e.g. "index.html" or
   *  "pages/about/index.html") — matched against each file's full project
   *  path, so same-named files in other folders never claim the preview. */
  filePath: string | null;
  /** Currently pinned version number, or null when showing the latest. */
  activeVersion: number | null;
  /** Pin a historical version (or null to return to the latest live file). */
  onSelectVersion: (source: PreviewVersionSource | null) => void;
  /** Bumped when project files change so the version list refetches (new run, edit save). */
  refreshKey?: number;
}

/**
 * Version switcher backed by `project_file_versions` DB history. Resolves the
 * project file for the current preview by its project path, loads its real version history,
 * and only renders when there are at least two versions to switch between — so
 * it never claims to switch versions that don't exist on disk.
 */
export function SessionVersionPicker({
  projectId,
  filePath,
  activeVersion,
  onSelectVersion,
  refreshKey = 0,
}: SessionVersionPickerProps): ReactElement | null {
  const [fileId, setFileId] = useState<string | null>(null);
  const [versions, setVersions] = useState<FileVersion[]>([]);
  const [open, setOpen] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey is a refetch trigger, not read in the body
  useEffect(() => {
    if (!projectId || !filePath) {
      setFileId(null);
      setVersions([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const target = await resolveProjectPath(projectId, filePath);
        if (cancelled) return;
        if (target.kind !== "file") {
          setFileId(null);
          setVersions([]);
          return;
        }
        const list = await listFileVersions(target.file.id);
        if (cancelled) return;
        setFileId(target.file.id);
        setVersions(list);
      } catch {
        if (!cancelled) {
          setFileId(null);
          setVersions([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, filePath, refreshKey]);

  if (!fileId || versions.length <= 1) return null;

  const latestVersion = versions[0]?.versionNumber ?? null;
  const activeNumber = activeVersion ?? latestVersion;

  const handleSelect = (version: FileVersion) => {
    onSelectVersion(version.versionNumber === latestVersion ? null : { fileId, versionNumber: version.versionNumber });
    setOpen(false);
  };

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        type="button"
        aria-label={`Version history (current: v${activeNumber} of ${versions.length})`}
        className={cn(
          "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-input bg-input/20 px-2 text-xs text-foreground outline-none transition-colors hover:bg-input/50 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 dark:bg-input/30 dark:hover:bg-input/50",
          open && "border-ring",
        )}
      >
        <span className="font-medium text-foreground">v{activeNumber}</span>
        <ChevronDown className={cn("size-3.5 text-muted-foreground transition-transform", open && "rotate-180")} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-72 w-56 overflow-y-auto">
        {versions.map((v) => {
          const isActive = v.versionNumber === activeNumber;
          return (
            <DropdownMenuItem
              key={v.versionNumber}
              onSelect={() => handleSelect(v)}
              className={cn("flex items-center justify-between gap-3 text-xs", isActive && "bg-muted text-foreground")}
            >
              <span className="flex items-center gap-2">
                <span className="font-medium text-foreground">v{v.versionNumber}</span>
                {v.versionNumber === latestVersion && <span className="text-muted-foreground">latest</span>}
              </span>
              <span className="text-muted-foreground">{formatRelativeShort(v.createdAt)}</span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
