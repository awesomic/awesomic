import { type ReactElement, useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import type { Schedule } from "@/api/scheduled-runs";
import { FloatingNewChatComposer } from "@/components/project/floating-new-chat-composer";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import { PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS } from "@/components/prompt/composer-mobile/use-mobile-composer-dock";
import { ExecutionsTable } from "@/components/scheduled/ExecutionsTable";
import { SchedulesTable } from "@/components/scheduled/SchedulesTable";
import { MobilePageHeaderRow } from "@/components/shell/nav-mobile/MobilePageHeaderRow";
import { PhoneDockScrim } from "@/components/shell/phone-dock-scrim";
import { StyleScope } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { useProjectStore } from "@/stores/project-store";
import { useScheduledRunsStore } from "@/stores/scheduled-runs-store";

/**
 * `/scheduled` — cron-for-agents dashboard. A prompt bar on top creates an
 * ad-hoc task, then a "Recent runs" table (with the soonest pending fire
 * pinned) and a "Schedules" table for the active project.
 *
 * Renders in Maia (preset bbVKEbb), like Recents; its menus and dialogs follow through the scope.
 */
export function ScheduledRunsPage(): ReactElement {
  return (
    <StyleScope style="maia">
      <ScheduledRunsPageContent />
    </StyleScope>
  );
}

function ScheduledRunsPageContent(): ReactElement {
  const mobileViewport = useMobileViewport();
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const projects = useProjectStore((s) => s.projects);

  const schedules = useScheduledRunsStore((s) => s.schedules);
  const executions = useScheduledRunsStore((s) => s.executions);
  const nextPendingFire = useScheduledRunsStore((s) => s.nextPendingFire);
  const isLoading = useScheduledRunsStore((s) => s.isLoading);
  const error = useScheduledRunsStore((s) => s.error);
  const fetchForProject = useScheduledRunsStore((s) => s.fetchForProject);
  const pause = useScheduledRunsStore((s) => s.pause);
  const resume = useScheduledRunsStore((s) => s.resume);
  const runNow = useScheduledRunsStore((s) => s.runNow);
  const remove = useScheduledRunsStore((s) => s.remove);

  const [busyId, setBusyId] = useState<string | null>(null);

  // Schedules are team-scoped, so the dashboard loads regardless of an active
  // project. When the shared /new composer sets an active project, the same
  // value narrows this dashboard to that project's scheduled runs.
  useEffect(() => {
    void fetchForProject(activeProjectId);
  }, [activeProjectId, fetchForProject]);

  const projectNamesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) map.set(project.id, project.name);
    return map;
  }, [projects]);

  const schedulesById = useMemo(() => {
    const map = new Map<string, Schedule>();
    for (const schedule of schedules) map.set(schedule.id, schedule);
    return map;
  }, [schedules]);

  const withBusy = useCallback((id: string, action: (id: string) => Promise<unknown>) => {
    setBusyId(id);
    void action(id)
      .catch((err: unknown) => {
        toast.error(`Action failed: ${err instanceof Error ? err.message : "unknown error"}`);
      })
      .finally(() => setBusyId(null));
  }, []);

  const handleRunNow = useCallback(
    (id: string) => {
      setBusyId(id);
      void runNow(id)
        .then((result) => {
          if (result.status === "queued") toast.success("Run queued.");
          else if (result.status === "busy") toast.info("A run is already in progress.");
          else toast.info("This run was already queued.");
        })
        .catch((err: unknown) => {
          toast.error(`Run now failed: ${err instanceof Error ? err.message : "unknown error"}`);
        })
        .finally(() => setBusyId(null));
    },
    [runNow],
  );

  return (
    <div className="style-maia h-app-screen overflow-auto bg-background text-foreground">
      {/* Desktop padding follows the shell, not `md`: a phone held sideways is past `md`, and the
          desktop padding dropped the bottom clearance its tab bar needs. Cards vs tables likewise.
          Phone gutters, top and bottom clearance are Recents' (`recents-mobile-gutters`), which also
          carries the docked composer's phone sizing. */}
      <main className="recents-mobile-gutters mx-auto flex w-full max-w-wide flex-col gap-6 pt-[calc(var(--app-inset-top)+1rem)] pb-[calc(var(--app-inset-bottom)+14rem)] not-phone:gap-8 not-phone:px-6 not-phone:py-8">
        {mobileViewport ? (
          <>
            <PhoneDockScrim />
            {/* The row's own bottom margin is the gap to the first section, as on Recents. */}
            <div className="-mb-6">
              <MobilePageHeaderRow>
                <h1 className="min-w-0 flex-1 truncate font-heading text-lg font-semibold text-foreground">
                  Scheduled runs
                </h1>
              </MobilePageHeaderRow>
            </div>
          </>
        ) : (
          <div className="flex flex-col gap-1">
            <h1 className="font-heading text-2xl font-semibold tracking-tight">Scheduled runs</h1>
            <p className="text-sm text-muted-foreground">
              Run an agent prompt on a cron schedule. Submit one below to start a task right now.
            </p>
          </div>
        )}

        {/* The Recents composer: same component and phone docking as `RecentsPage`. */}
        <FloatingNewChatComposer
          ariaLabel="Start a task now"
          {...(mobileViewport
            ? {
                title: "Start a task now",
                // 12px bottom inset + 56px shared nav + 12px gap; keep keyboard docking unchanged.
                className: cn(
                  "phone:left-[calc(var(--app-inset-left)+0.75rem)] phone:right-[calc(var(--app-inset-right)+0.75rem)]",
                  PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS,
                  "phone:[&:not([data-keyboard-open])]:bottom-[calc(var(--app-inset-bottom)+5rem)]",
                ),
                composerClassName: "phone:shadow-lg",
              }
            : { className: "w-full" })}
        />

        {error && (
          <div className="rounded-md border border-error/30 bg-error/10 px-3 py-2 text-sm text-error" role="alert">
            {error}
          </div>
        )}

        <ExecutionsTable
          executions={executions}
          schedulesById={schedulesById}
          projectNamesById={projectNamesById}
          nextPendingFire={nextPendingFire}
        />

        <SchedulesTable
          schedules={schedules}
          projectNamesById={projectNamesById}
          busyId={busyId}
          onPause={(id) => withBusy(id, pause)}
          onResume={(id) => withBusy(id, resume)}
          onRunNow={handleRunNow}
          onDelete={(id) => withBusy(id, remove)}
        />

        {isLoading && schedules.length === 0 && (
          <p className="text-sm text-muted-foreground">Loading scheduled runs…</p>
        )}
      </main>
    </div>
  );
}
