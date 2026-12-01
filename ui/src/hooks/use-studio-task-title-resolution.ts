// Relative imports (AGENTS.md § Conditional gotchas): bun test's `@/*` alias resolution is
// unreliable for anything zustand-store-adjacent.
import { useEffect, useRef, useState } from "react";
import { ApiError } from "../api/client";
import { getProject } from "../api/projects";
import { fetchTaskDetail } from "../api/tasks";
import { isUuid } from "../lib/uuid";
import { useProjectStore } from "../stores/project-store";
import { useTaskStore } from "../stores/task-store";

export interface ResolvedTitleTask {
  id: string;
  title: string | null;
  brief: string;
}

export interface ResolvedTitleProject {
  id: string;
  name: string;
}

export interface StudioTaskTitleResolution {
  resolvedTask: ResolvedTitleTask | null;
  resolvedProject: ResolvedTitleProject | null;
}

/**
 * Resolves the task/project used for the browser tab title at `/tasks/:id`
 * when the task isn't in the local `tasks` store yet — a hard refresh before
 * the store is hydrated, or a direct deep link.
 *
 * `StudioDocumentTitle` (App.tsx) mounts once for the app's lifetime and
 * never unmounts, so a taskId that genuinely doesn't exist (a hard 404) must
 * be remembered for good: otherwise every unrelated store write — e.g. the
 * task-list's 15s background poll replacing the `tasks` array reference —
 * re-fires this fetch forever. Production incident: one dead taskId drew 284
 * requests over 40+ minutes from a single client.
 *
 * Two things do the actual work: (1) `existingTask`/`existingProjectForTask`
 * are narrowed selectors (the found row, not the whole array), so an
 * unrelated store write leaves them referentially unchanged and never
 * re-triggers the effect; (2) `confirmedAbsentTaskIdsRef` remembers a
 * definitive 404 so even a legitimate dependency change (a real
 * navigation back to the same dead taskId) short-circuits without refetching.
 */
export function useStudioTaskTitleResolution(taskId: string | null, hasUser: boolean): StudioTaskTitleResolution {
  const existingTask = useTaskStore((s) => (taskId ? (s.tasks.find((task) => task.id === taskId) ?? null) : null));
  const existingTaskProjectId = existingTask?.projectId ?? null;
  const existingProjectForTask = useProjectStore((s) =>
    existingTaskProjectId ? (s.projects.find((project) => project.id === existingTaskProjectId) ?? null) : null,
  );
  const [resolvedTask, setResolvedTask] = useState<ResolvedTitleTask | null>(null);
  const [resolvedProject, setResolvedProject] = useState<ResolvedTitleProject | null>(null);
  const confirmedAbsentTaskIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setResolvedTask(null);
    setResolvedProject(null);
    if (!taskId) return;
    if (existingTask) {
      setResolvedTask({ id: existingTask.id, title: existingTask.title, brief: existingTask.brief });
      if (existingProjectForTask) {
        setResolvedProject({ id: existingProjectForTask.id, name: existingProjectForTask.name });
      }
      return;
    }

    if (!hasUser) return;
    // A malformed id can never resolve (the API answers 400, not 404), so
    // record it as absent without spending a request. Same guard as
    // use-agent-task-resolution: both read the id straight from the URL.
    if (!isUuid(taskId)) {
      confirmedAbsentTaskIdsRef.current.add(taskId);
      return;
    }
    if (confirmedAbsentTaskIdsRef.current.has(taskId)) return;

    let cancelled = false;
    void fetchTaskDetail(taskId)
      .then((detail) => {
        if (cancelled) return;
        setResolvedTask({ id: detail.id, title: detail.title, brief: detail.brief });
        if (detail.projectId) {
          const localProject = useProjectStore.getState().projects.find((project) => project.id === detail.projectId);
          if (localProject) {
            setResolvedProject({ id: localProject.id, name: localProject.name });
          } else {
            void getProject(detail.projectId)
              .then(({ project }) => {
                if (!cancelled) setResolvedProject({ id: project.id, name: project.name });
              })
              .catch(() => {});
          }
        }
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 404) {
          confirmedAbsentTaskIdsRef.current.add(taskId);
        }
        if (!cancelled) setResolvedTask(null);
      });
    return () => {
      cancelled = true;
    };
  }, [existingProjectForTask, existingTask, taskId, hasUser]);

  return { resolvedTask, resolvedProject };
}
