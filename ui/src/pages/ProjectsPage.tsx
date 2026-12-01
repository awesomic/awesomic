import { HugeiconsIcon } from "@hugeicons/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { PlusSignIcon } from "@/components/maia/hugeicons";
import { EmptyProjectCanvas } from "@/components/project/EmptyProjectCanvas";
import { ProjectCreatedPrompt } from "@/components/project/ProjectCreatedPrompt";
import { type ProjectCreateInput, ProjectCreatePanel } from "@/components/project/ProjectCreatePanel";
import { ProjectRow, ProjectRowsHeader } from "@/components/project/ProjectRow";
import { ProjectTile } from "@/components/project/ProjectTile";
import { PROJECT_THUMB_ASPECT_CLASS } from "@/components/project/project-thumb-aspect";
import { MobileNewProjectCta } from "@/components/project/projects-mobile/MobileNewProjectCta";
import { MobileProjectsHeader } from "@/components/project/projects-mobile/MobileProjectsHeader";
import { usePhoneProjectsQuery } from "@/components/project/projects-mobile/use-phone-projects-query";
import {
  ProjectsFilterChips,
  ProjectsSearchInput,
  type ProjectsViewMode,
  ProjectsViewSwitch,
  projectsSummary,
} from "@/components/project/projects-toolbar";
import { DisabledReasonTooltip } from "@/components/team-plans/disabled-reason-tooltip";
import { Button, Skeleton, StyleScope, Table, TableBody } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { useDashboardScrollRestoration } from "@/hooks/use-dashboard-scroll-restoration";
import { useTabOwnedNavigate } from "@/hooks/use-tab-owned-navigate";
import { deriveProjectName } from "@/lib/derive-project-name";
import { orderProjectsByFavorites } from "@/lib/project-rail-preferences";
import { PROJECTS_FILTER_KEYS, type ProjectsFilterValue } from "@/lib/projects-filter";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { TABLET_TOUCH_BUTTON } from "@/lib/tablet-touch";
import { groupTaskArtifactPreviewsByProject } from "@/lib/task-artifact-preview";
import { NEEDS_AGENT_PLAN } from "@/lib/team-plans/free-plan-state";
import { useFreePlanState } from "@/lib/team-plans/use-free-plan-state";
import { uploadFileToProject } from "@/lib/upload-file";
import { useAuthStore } from "@/stores/auth-store";
import { useDashboardSearchStore } from "@/stores/dashboard-search-store";
import { useProjectFavoritesStore } from "@/stores/project-favorites-store";
import { useProjectStore } from "@/stores/project-store";
import { useTaskStore } from "@/stores/task-store";

/**
 * `/projects` route — tile grid of active projects. FINAL-PLAN §4.3 + §4.4.
 *
 * When empty, `EmptyProjectCanvas` offers onboarding tiles + drop-to-create:
 * dropping files with no project creates one, uploads the files, and
 * surfaces a 10-second rename prompt (FINAL-PLAN §4.4).
 */

type ViewMode = ProjectsViewMode;

const LIST_SKELETON_KEYS = ["a", "b", "c", "d", "e"] as const;

function readStoredProjectsFilter(): ProjectsFilterValue {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEYS.projectsFilter);
    return (PROJECTS_FILTER_KEYS as readonly string[]).includes(raw ?? "") ? (raw as ProjectsFilterValue) : "all";
  } catch {
    return "all";
  }
}

function readStoredViewMode(): ViewMode {
  try {
    return window.localStorage.getItem(STORAGE_KEYS.projectsViewMode) === "list" ? "list" : "card";
  } catch {
    return "card";
  }
}

/** Projects renders in Maia (preset bbVKEbb), like Recents; its menus and dialogs follow through the scope. */
export function ProjectsPage() {
  return (
    <StyleScope style="maia">
      <ProjectsPageContent />
    </StyleScope>
  );
}

function ProjectsPageContent() {
  const navigate = useNavigate();
  const beginTabOwnedNavigation = useTabOwnedNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { projects, isLoading, error, fetchProjects } = useProjectStore();
  const tasks = useTaskStore((s) => s.tasks);
  const fetchTasks = useTaskStore((s) => s.fetchTasks);
  const currentUser = useAuthStore((s) => s.user);
  // A Free member cannot create projects, Talent or not.
  const newProjectDisabledReason = useFreePlanState().free ? NEEDS_AGENT_PLAN : undefined;
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<ViewMode>(() => readStoredViewMode());
  const [filter, setFilter] = useState<ProjectsFilterValue>(() => readStoredProjectsFilter());
  const favoriteProjectIds = useProjectFavoritesStore((state) => state.favoriteProjectIds);
  const toggleFavorite = useProjectFavoritesStore((state) => state.toggleFavorite);

  /** Set during drop-to-create; drives the rename prompt. */
  const [pendingCreate, setPendingCreate] = useState<{ projectId: string; defaultName: string } | null>(null);

  useEffect(() => {
    void fetchProjects();
  }, [fetchProjects]);

  useEffect(() => {
    try {
      window.sessionStorage.setItem(STORAGE_KEYS.lastDashboard, "/projects");
    } catch {
      // sessionStorage unavailable (private mode, quota) — back button falls back to /recents.
    }
  }, []);

  useEffect(() => {
    void fetchTasks();
  }, [fetchTasks]);

  useEffect(() => {
    if (searchParams.get("create") === "1" && !newProjectDisabledReason) setCreating(true);
  }, [newProjectDisabledReason, searchParams]);

  const closeCreatePanel = useCallback(() => {
    setCreating(false);
    if (searchParams.get("create") !== "1") return;
    const next = new URLSearchParams(searchParams);
    next.delete("create");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  const handleCreate = async (input: ProjectCreateInput) => {
    // Captured before the first await so the project lands in the tab it started in.
    const navigateOwned = beginTabOwnedNavigation();
    setBusy(true);
    try {
      const created = await useProjectStore.getState().createProject(input);
      closeCreatePanel();
      navigateOwned(`/projects/${created.id}`);
    } catch (err) {
      toast.error(`Failed to create project: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDropCreate = useCallback(
    async (files: File[]) => {
      if (files.length === 0 || busy) return;
      const defaultName = deriveProjectName(files);
      setBusy(true);
      try {
        const created = await useProjectStore.getState().createProject({ name: defaultName });
        // Kick off uploads — fire-and-forget; errors toast but don't block the rename prompt.
        for (const file of files) {
          uploadFileToProject(created.id, file).catch((err: unknown) =>
            toast.error(`Upload failed for ${file.name}: ${err instanceof Error ? err.message : "unknown error"}`),
          );
        }
        setPendingCreate({ projectId: created.id, defaultName });
      } catch (err) {
        toast.error(`Couldn't create project: ${err instanceof Error ? err.message : "unknown error"}`);
      } finally {
        setBusy(false);
      }
    },
    [busy],
  );

  const dismissPendingAndNavigate = useCallback(() => {
    if (!pendingCreate) return;
    const { projectId } = pendingCreate;
    setPendingCreate(null);
    navigate(`/projects/${projectId}`);
  }, [pendingCreate, navigate]);

  const handleCommitRename = useCallback(
    async (nextName: string) => {
      if (!pendingCreate) return;
      try {
        await useProjectStore.getState().updateProject(pendingCreate.projectId, { name: nextName });
      } catch (err) {
        toast.error(`Couldn't rename: ${err instanceof Error ? err.message : "unknown error"}`);
      }
      dismissPendingAndNavigate();
    },
    [pendingCreate, dismissPendingAndNavigate],
  );

  const handleUndo = useCallback(async () => {
    if (!pendingCreate) return;
    const { projectId } = pendingCreate;
    setPendingCreate(null);
    try {
      await useProjectStore.getState().deleteProject(projectId);
      toast.info("Project undone");
    } catch (err) {
      toast.error(`Couldn't undo: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  }, [pendingCreate]);

  const toggleProjectFavorite = useCallback(
    (projectId: string) => {
      void toggleFavorite(projectId).catch(() => {
        toast.error("Couldn't update the pin. Try again.");
      });
    },
    [toggleFavorite],
  );

  const handleRenameProject = useCallback(async (projectId: string, nextName: string) => {
    try {
      await useProjectStore.getState().updateProject(projectId, { name: nextName });
    } catch (err) {
      toast.error(`Couldn't rename project: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  }, []);

  const handleDeleteProject = useCallback(async (projectId: string, projectName: string) => {
    try {
      await useProjectStore.getState().deleteProject(projectId);
      toast.success(`"${projectName}" deleted`);
    } catch (err) {
      toast.error(`Couldn't delete project: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  }, []);

  const updateFilter = useCallback((next: ProjectsFilterValue) => {
    setFilter(next);
    try {
      window.localStorage.setItem(STORAGE_KEYS.projectsFilter, next);
    } catch {
      return;
    }
  }, []);

  const updateView = useCallback((next: ViewMode) => {
    setView(next);
    try {
      window.localStorage.setItem(STORAGE_KEYS.projectsViewMode, next);
    } catch {
      return;
    }
  }, []);

  const submittedQuery = useDashboardSearchStore((s) => s.submittedQuery);
  const { phoneQuery, setPhoneQuery, query } = usePhoneProjectsQuery(submittedQuery);
  const trimmedSearch = query.trim();
  const favoriteProjectIdSet = useMemo(() => new Set(favoriteProjectIds), [favoriteProjectIds]);
  const sortedProjects = useMemo(
    () => orderProjectsByFavorites(projects, favoriteProjectIdSet),
    [favoriteProjectIdSet, projects],
  );
  const userProjects = useMemo(() => {
    let next = sortedProjects;
    if (filter === "mine") {
      next = next.filter((p) => p.createdBy === currentUser?.id);
    } else if (filter === "team") {
      next = next.filter((p) => p.visibility === "team");
    }
    const q = trimmedSearch.toLowerCase();
    if (q.length === 0) return next;
    return next.filter((p) => {
      const haystack = `${p.name} ${p.description ?? ""}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [sortedProjects, trimmedSearch, filter, currentUser?.id]);
  const projectGenerationPreviews = useMemo(() => groupTaskArtifactPreviewsByProject(tasks, 3), [tasks]);
  // Onboarding empty state only when the user genuinely has no projects — a
  // search miss is a different empty state below.
  const empty = !isLoading && projects.length === 0 && !error && !pendingCreate;
  const pinnedCount = useMemo(
    () => userProjects.filter((p) => favoriteProjectIdSet.has(p.id)).length,
    [favoriteProjectIdSet, userProjects],
  );
  const summary = projectsSummary(userProjects.length, pinnedCount);
  const noSearchMatches = !isLoading && !empty && trimmedSearch.length > 0 && userProjects.length === 0;
  // A filter (My projects, Team) can leave nothing to show while other projects exist.
  const noFilterMatches = !isLoading && !empty && !noSearchMatches && projects.length > 0 && userProjects.length === 0;

  const scrollRef = useRef<HTMLElement>(null);
  const { highlightedCardId, recordCardClick } = useDashboardScrollRestoration({
    storageKey: "/projects",
    scrollRef,
    ready: !isLoading && userProjects.length > 0,
  });

  // The phone bottom padding clears the floating "New project" button (its top sits 8rem above
  // the inset: tab bar, gap, 3rem button) plus the 0.75rem gap the button keeps above the tab bar,
  // so the last row's names scroll fully into view. Held sideways the button moves to the header
  // row and the original tab-bar clearance is enough.
  return (
    <main
      ref={scrollRef}
      className="style-maia recents-mobile-gutters h-app-screen overflow-y-auto pt-[calc(var(--app-inset-top)+1rem)] pb-[calc(var(--app-inset-bottom)+8.75rem)] phone-landscape:pb-[calc(var(--app-inset-bottom)+7.25rem)] not-phone:px-10 not-phone:pt-[14px] not-phone:pb-[calc(2.5rem)]"
    >
      <MobileProjectsHeader
        filter={filter}
        onFilterChange={updateFilter}
        view={view}
        onViewChange={updateView}
        query={phoneQuery}
        onQueryChange={setPhoneQuery}
        summary={isLoading && projects.length === 0 ? null : summary}
        newProjectDisabledReason={newProjectDisabledReason}
        onCreate={() => setCreating(true)}
      />

      <div className="mb-4 hidden items-center gap-3 not-phone:flex">
        <h2 className="font-heading text-base font-semibold leading-7 text-foreground">Projects</h2>
        {isLoading && projects.length === 0 ? null : (
          <span className="truncate text-sm text-muted-foreground">{summary}</span>
        )}
        <div className="ml-auto shrink-0">
          <DisabledReasonTooltip reason={newProjectDisabledReason}>
            <Button
              className={TABLET_TOUCH_BUTTON}
              disabled={!!newProjectDisabledReason}
              onClick={() => setCreating(true)}
            >
              <HugeiconsIcon icon={PlusSignIcon} strokeWidth={2} aria-hidden data-icon="inline-start" />
              New project
            </Button>
          </DisabledReasonTooltip>
        </div>
      </div>

      <div className="mb-4 hidden flex-wrap items-center gap-2 not-phone:flex">
        <ProjectsSearchInput value={phoneQuery} onChange={setPhoneQuery} className="w-64" />
        <ProjectsFilterChips value={filter} onChange={updateFilter} />
        <div className="ml-auto">
          <ProjectsViewSwitch value={view} onChange={updateView} />
        </div>
      </div>

      {error && (
        <div className="mb-4 flex items-center gap-2 rounded-2xl bg-destructive/10 px-4 py-3 text-sm text-destructive phone:text-base">
          <span>Couldn't load projects.</span>
          <Button variant="ghost" size="sm" className="h-auto p-0 underline" onClick={() => fetchProjects()}>
            Retry
          </Button>
        </div>
      )}

      {isLoading && projects.length === 0 && view === "card" && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 phone-wide:grid-cols-2 phone-landscape-wide:grid-cols-3 tablet-compact-short:grid-cols-3 lg:grid-cols-3 xl:grid-cols-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={`project-skeleton-${i}`} className={cn("w-full rounded-2xl", PROJECT_THUMB_ASPECT_CLASS)} />
          ))}
        </div>
      )}

      {isLoading && projects.length === 0 && view === "list" && (
        <div className="overflow-hidden rounded-2xl bg-card ring-1 ring-foreground/10">
          {LIST_SKELETON_KEYS.map((key) => (
            <div
              key={`project-row-skeleton-${key}`}
              className="flex items-center gap-3 border-b px-4 py-3 last:border-b-0"
            >
              <Skeleton className="size-10 shrink-0 rounded-xl phone:size-12" />
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <Skeleton className="h-4 w-1/3" />
                <Skeleton className="h-3 w-1/2" />
              </div>
            </div>
          ))}
        </div>
      )}

      {empty && (
        <EmptyProjectCanvas
          title="Start with a project"
          subtitle="Drop files here to create your first project."
          onFiles={handleDropCreate}
          disabled={busy || !!newProjectDisabledReason}
        />
      )}

      {noSearchMatches && (
        <div className="rounded-2xl border border-dashed border-border bg-muted/40 px-6 py-12 text-center">
          <p className="font-heading text-sm font-semibold text-foreground phone:text-base">
            No projects match "{trimmedSearch}"
          </p>
          <p className="mt-1 text-sm text-muted-foreground phone:text-base">Clear the search to see all projects.</p>
        </div>
      )}

      {noFilterMatches && (
        <div className="rounded-2xl border border-dashed border-border bg-muted/40 px-6 py-12 text-center">
          <p className="font-heading text-sm font-semibold text-foreground phone:text-base">No projects here yet</p>
          <p className="mt-1 text-sm text-muted-foreground phone:text-base">Switch to All projects to see the rest.</p>
        </div>
      )}

      {/* Two columns on the wide phone shell (an iPhone Duo's inner screen held upright, 626px), three on
          its inner screen held sideways (`tablet-compact-short`): one 4:3 tile per screen otherwise. */}
      {!empty && !noSearchMatches && view === "card" && userProjects.length > 0 && (
        <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 phone-wide:grid-cols-2 phone-landscape-wide:grid-cols-3 tablet-compact-short:grid-cols-3 lg:grid-cols-3 xl:grid-cols-4">
          {userProjects.map((p) => (
            <li key={p.id}>
              <Link
                to={`/projects/${p.id}`}
                onClick={() => recordCardClick(p.id)}
                // A wide phone shell (and a Pro Max held sideways, three tiles to its 672px column) lets a
                // tile's name wrap to two lines; the row's tiles share its height.
                className="block rounded-2xl focus:outline-none focus-visible:ring-2 focus-visible:ring-ring phone-wide:h-full phone-landscape-wide:h-full"
              >
                <ProjectTile
                  name={p.name}
                  slug={p.slug}
                  coverImagePath={p.coverImagePath}
                  inbox={p.kind === "inbox"}
                  updatedAt={p.updatedAt}
                  visibility={p.visibility}
                  collaborators={p.collaborators}
                  generationPreviews={projectGenerationPreviews.get(p.id) ?? []}
                  favorite={favoriteProjectIdSet.has(p.id)}
                  onToggleFavorite={() => toggleProjectFavorite(p.id)}
                  {...(p.kind === "inbox"
                    ? {}
                    : {
                        onRename: (next: string) => handleRenameProject(p.id, next),
                        onDelete: () => handleDeleteProject(p.id, p.name),
                      })}
                  className={cn(highlightedCardId === p.id && "ring-2 ring-ring")}
                />
              </Link>
            </li>
          ))}
        </ul>
      )}

      {!empty && !noSearchMatches && view === "list" && userProjects.length > 0 && (
        <div className="overflow-hidden rounded-2xl bg-card ring-1 ring-foreground/10">
          <Table className="table-fixed">
            <ProjectRowsHeader />
            <TableBody>
              {userProjects.map((p) => (
                <ProjectRow
                  key={p.id}
                  name={p.name}
                  slug={p.slug}
                  description={p.description}
                  updatedAt={p.updatedAt}
                  coverImagePath={p.coverImagePath}
                  inbox={p.kind === "inbox"}
                  visibility={p.visibility}
                  collaborators={p.collaborators}
                  generationPreviews={projectGenerationPreviews.get(p.id) ?? []}
                  highlighted={highlightedCardId === p.id}
                  favorite={favoriteProjectIdSet.has(p.id)}
                  onToggleFavorite={() => toggleProjectFavorite(p.id)}
                  {...(p.kind === "inbox"
                    ? {}
                    : {
                        onRename: (next: string) => handleRenameProject(p.id, next),
                        onDelete: () => handleDeleteProject(p.id, p.name),
                      })}
                  onClick={() => {
                    recordCardClick(p.id);
                    navigate(`/projects/${p.id}`);
                  }}
                />
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <MobileNewProjectCta onClick={() => setCreating(true)} disabledReason={newProjectDisabledReason} />

      <ProjectCreatePanel open={creating} busy={busy} onClose={closeCreatePanel} onSubmit={handleCreate} />

      {pendingCreate && (
        <ProjectCreatedPrompt
          defaultName={pendingCreate.defaultName}
          onCommit={handleCommitRename}
          onUndo={handleUndo}
          onTimeout={dismissPendingAndNavigate}
        />
      )}
    </main>
  );
}
