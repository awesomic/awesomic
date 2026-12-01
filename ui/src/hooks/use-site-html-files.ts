import { useEffect, useState } from "react";
import { toast } from "sonner";
import type { ProjectFile } from "@/api/files";
import { listHtmlNamedFiles } from "@/lib/site-html-files";

/** Where a site's HTML source list is; `idle` before any load was asked for. */
export type SiteHtmlFilesState = "idle" | "loading" | "ready" | "failed";

const EMPTY_FILES: ProjectFile[] = [];

/**
 * The project's HTML-named files for a site's page pickers, loaded only while
 * `enabled`. The list reloads per site, a new project or site never shows the
 * previous one's files, and an aborted load never writes state.
 */
export function useSiteHtmlFiles(
  projectId: string | null | undefined,
  siteId: string | null,
  enabled: boolean,
): { files: ProjectFile[]; state: SiteHtmlFilesState } {
  const [files, setFiles] = useState<ProjectFile[]>(EMPTY_FILES);
  const [state, setState] = useState<SiteHtmlFilesState>("idle");

  useEffect(() => {
    setFiles(EMPTY_FILES);
    if (!projectId || !siteId || !enabled) {
      setState("idle");
      return;
    }
    const controller = new AbortController();
    setState("loading");
    listHtmlNamedFiles(projectId, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setFiles(loaded);
        setState("ready");
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setState("failed");
        toast.error(`Couldn't load HTML files: ${err instanceof Error ? err.message : "unknown"}`);
      });
    return () => controller.abort();
  }, [enabled, projectId, siteId]);

  return { files, state };
}
