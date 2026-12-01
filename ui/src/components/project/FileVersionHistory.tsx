import { useEffect, useState } from "react";
import { type FileVersion, listFileVersions } from "../../api/file-versions";
import { ClockIcon } from "../icons";
import { Badge } from "../ui";
import { formatProjectFileBytes } from "./project-file-format";

interface FileVersionHistoryProps {
  fileId: string;
  requested: boolean;
  loadVersions?: (fileId: string) => Promise<FileVersion[]>;
}

/** File-scoped history shown only after the user requests it from Files. */
export function FileVersionHistory({ fileId, requested, loadVersions = listFileVersions }: FileVersionHistoryProps) {
  const [versions, setVersions] = useState<FileVersion[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!requested) return;
    let cancelled = false;
    setLoading(true);
    setError(false);
    void loadVersions(fileId)
      .then((next) => {
        if (!cancelled) setVersions(next);
      })
      .catch(() => {
        if (!cancelled) {
          setVersions([]);
          setError(true);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [fileId, loadVersions, requested]);

  if (!requested) return null;
  if (loading) {
    return <p className="p-3 text-sm text-muted-foreground">Loading file history...</p>;
  }
  if (error) {
    return <p className="p-3 text-sm text-destructive">Couldn't load file history.</p>;
  }
  if (versions.length === 0) {
    return <p className="p-3 text-sm text-muted-foreground">No earlier file versions.</p>;
  }

  return (
    <section className="p-3" aria-label="File history">
      <div className="mb-3 flex items-center gap-2">
        <ClockIcon className="size-4 text-muted-foreground" />
        <h3 className="text-sm font-semibold text-foreground">File history</h3>
      </div>
      <ol className="divide-y divide-border rounded-md border border-border">
        {versions.map((version, index) => (
          <li key={version.versionNumber} className="flex items-start justify-between gap-4 px-3 py-2.5 text-xs">
            <div className="flex min-w-0 items-start gap-2">
              <Badge variant={index === 0 ? "default" : "secondary"}>v{version.versionNumber}</Badge>
              <div className="min-w-0">
                <p className="text-foreground">{index === 0 ? "Current file" : "Earlier file version"}</p>
                {version.changeNote && <p className="mt-0.5 truncate text-muted-foreground">{version.changeNote}</p>}
              </div>
            </div>
            <div className="shrink-0 text-right text-muted-foreground">
              <p>{new Date(version.createdAt).toLocaleString()}</p>
              <p>{formatProjectFileBytes(version.sizeBytes)}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
