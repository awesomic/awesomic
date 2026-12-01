import { useEffect, useState } from "react";
import type { Project } from "../api/projects";
import { type ChatProjectCrumb, resolveChatProjectCrumb } from "../lib/chat-project-crumb";
import { useProjectStore } from "../stores/project-store";

/**
 * The chat breadcrumb's project slot. On a direct open or reload the projects store isn't hydrated
 * yet, so the project selector and the Sharing panel have nothing to render: hydrate it once when the
 * project is missing, and remember when that lookup finished for this id, success or failure, so the
 * breadcrumb stops waiting once both the list and the by-id read have answered.
 */
export function useChatProjectCrumb({
  taskMetadataResolved,
  projectId,
  project,
  projectReadSettled,
}: {
  taskMetadataResolved: boolean;
  projectId: string | null;
  project: Project | null;
  /** The by-id read from `useProjectLookup` has finished. */
  projectReadSettled: boolean;
}): ChatProjectCrumb {
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  const [listSettledFor, setListSettledFor] = useState<string | null>(null);

  useEffect(() => {
    if (!projectId || project) return;
    let cancelled = false;
    setListSettledFor(null);
    const settle = () => {
      if (!cancelled) setListSettledFor(projectId);
    };
    void fetchProjects().then(settle, settle);
    return () => {
      cancelled = true;
    };
  }, [projectId, project, fetchProjects]);

  return resolveChatProjectCrumb({
    taskMetadataResolved,
    projectId,
    project,
    // Keyed by id: on the first render after a chat switch the old id's answer must not count.
    lookupSettled: listSettledFor === projectId && projectReadSettled,
  });
}
