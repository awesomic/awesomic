import { useEffect, useState } from "react";
import { Navigate, useParams } from "react-router-dom";
import { ApiError } from "@/api/client";
import { getProject, listProjects } from "@/api/projects";
import { fetchTaskDetail } from "@/api/tasks";
import { useProjectsEnabled } from "@/lib/use-projects-enabled";

/**
 * Resolves `/tasks/:taskId` → `/projects/:projectId`. Mounts briefly on
 * the old deep-link, waits for the resolver, then redirects.
 *
 * FINAL-PLAN §4.4 T1.B.5 "task URLs still work post-migration". Legacy
 * tasks without a `projectId` (pre-052) fall through to the Default Project
 * view on `/projects`; the grid will surface that tile for them.
 *
 * Preserve task context with `?task=` so the project page can open the
 * generation chat instead of dropping users into an empty project prompt.
 */

type State =
  | { kind: "loading" }
  | { kind: "resolved"; to: string }
  | { kind: "not-found" }
  | { kind: "error"; message: string };

export function TaskRedirect() {
  const { taskId } = useParams<{ taskId: string }>();
  const [state, setState] = useState<State>({ kind: "loading" });
  const projectsEnabled = useProjectsEnabled();

  useEffect(() => {
    if (!taskId) {
      setState({ kind: "not-found" });
      return;
    }
    let cancelled = false;
    const resolveDefaultProjectFallback = async () => {
      if (cancelled) return;
      // Logged-out traffic should never get here because ProtectedRoute
      // wraps this page, but keep the fallback for test harnesses.
      if (!projectsEnabled) {
        setState({ kind: "resolved", to: "/" });
        return;
      }
      try {
        const projects = await listProjects();
        if (cancelled) return;
        const defaultProject = projects.find((p) => p.kind === "inbox");
        if (defaultProject) {
          setState({ kind: "resolved", to: `/projects/${defaultProject.id}?task=${encodeURIComponent(taskId)}` });
        } else {
          setState({ kind: "not-found" });
        }
      } catch (err) {
        if (cancelled) return;
        setState({ kind: "error", message: err instanceof Error ? err.message : "Couldn't resolve Default Project" });
      }
    };

    fetchTaskDetail(taskId)
      .then(async (task) => {
        if (cancelled) return;
        if (!task.projectId) {
          // Pre-052 task with no project binding — resolve to the team's
          // Default Project container (Codex /review round-11 — 2026-04-22).
          await resolveDefaultProjectFallback();
          return;
        }
        // Archived projects still appear on `tasks.project_id` rows, but
        // `/projects/:id` hard-404s them via `withProjectAccess(status='active')`.
        // Probe the project first; on 404 fall through to Default Project so the
        // deep link degrades instead of dead-ending (Codex /review
        // round-7 — 2026-04-23).
        try {
          await getProject(task.projectId);
          if (!cancelled) {
            setState({ kind: "resolved", to: `/projects/${task.projectId}?task=${encodeURIComponent(taskId)}` });
          }
        } catch (err) {
          if (cancelled) return;
          if (err instanceof ApiError && err.status === 404) {
            await resolveDefaultProjectFallback();
          } else {
            setState({ kind: "error", message: err instanceof Error ? err.message : "Couldn't resolve project" });
          }
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setState({ kind: "error", message: err instanceof Error ? err.message : "Couldn't resolve task" });
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, projectsEnabled]);

  if (state.kind === "resolved") return <Navigate to={state.to} replace />;
  // Fallback for test harnesses or logged-out edge cases.
  if (state.kind === "not-found") return <Navigate to={projectsEnabled ? "/projects" : "/"} replace />;
  if (state.kind === "error") {
    const backHref = projectsEnabled ? "/projects" : "/";
    return (
      <main className="flex min-h-screen items-center justify-center px-6 text-center">
        <div className="flex flex-col gap-2">
          <h1 className="font-heading text-lg font-semibold text-foreground">We lost the thread</h1>
          <p className="text-sm text-muted-foreground">{state.message}</p>
          <a href={backHref} className="text-sm text-foreground hover:underline">
            Back to projects
          </a>
        </div>
      </main>
    );
  }
  return (
    <main className="flex min-h-screen items-center justify-center" aria-label="Loading task">
      <div
        role="progressbar"
        className="h-5 w-5 animate-spin rounded-full border-2 border-foreground border-t-transparent"
      />
    </main>
  );
}
