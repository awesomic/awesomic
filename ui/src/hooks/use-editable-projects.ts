import { useEffect, useMemo } from "react";
import type { Project } from "../api/projects";
import { editableProjects } from "../lib/editable-projects";
import { useProjectStore } from "../stores/project-store";
import { useProjectById } from "./use-project-by-id";

/** Projects a new chat can target, including the active project when another team shares it. */
export function useEditableProjects(activeProjectId: string | null): Project[] {
  const teamProjects = useProjectStore((s) => s.projects);
  const projectInView = useProjectById(activeProjectId);
  return useMemo(() => editableProjects(teamProjects, projectInView), [projectInView, teamProjects]);
}

/** Editable team projects for a scope picker, refreshed each time the picker opens. */
export function useEditableProjectPicker(open: boolean): {
  projects: Project[];
  error: string | null;
  retry: () => void;
} {
  const projects = useEditableProjects(null);
  const error = useProjectStore((s) => s.error);
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  useEffect(() => {
    if (open) void fetchProjects();
  }, [fetchProjects, open]);
  return { projects, error, retry: () => void fetchProjects() };
}
