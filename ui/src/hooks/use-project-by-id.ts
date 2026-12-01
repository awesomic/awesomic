import { useEffect, useState } from "react";
import { getProject, type Project } from "../api/projects";
import { useProjectStore } from "../stores/project-store";

/**
 * The project the page is about. The store lists only the viewer's own team's
 * projects, so a project shared from another team is read by id instead.
 * `project` is `null` while unknown — loading, or the read failed; `settled`
 * tells the two apart.
 */
export function useProjectLookup(projectId: string | null): { project: Project | null; settled: boolean } {
  const listed = useProjectStore((s) => (projectId ? (s.projects.find((p) => p.id === projectId) ?? null) : null));
  const isListed = listed !== null;
  const [state, setState] = useState<{ projectId: string; project: Project | null } | null>(null);

  useEffect(() => {
    if (!projectId || isListed) return;
    let cancelled = false;
    // A new read starts unsettled: an earlier failure must not answer for it.
    setState((current) => (current?.project === null ? null : current));
    getProject(projectId).then(
      (result) => {
        if (!cancelled) setState({ projectId, project: result.project });
      },
      () => {
        if (!cancelled) setState({ projectId, project: null });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [isListed, projectId]);

  if (listed) return { project: listed, settled: true };
  const read = state && state.projectId === projectId ? state : null;
  return { project: read?.project ?? null, settled: read !== null };
}

export function useProjectById(projectId: string | null): Project | null {
  return useProjectLookup(projectId).project;
}
