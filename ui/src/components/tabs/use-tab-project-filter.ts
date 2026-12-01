import { useEffect, useMemo } from "react";
import { chipsShownUnderFilter, projectFilterIsStale, projectKeyForPath } from "../../stores/tab-project-filter";
import { useTabTaskProjects } from "../../stores/tab-task-projects";
import { type TabDescriptor, useTabsStore } from "../../stores/tabs-store";
import { useTaskStore } from "../../stores/task-store";
import { tabTaskId } from "./tab-meta";

export function useTabProjectKeys(tabs: readonly TabDescriptor[]): ReadonlyMap<string, string> {
  const taskIds = useMemo(() => [...new Set(tabs.flatMap((tab) => tabTaskId(tab.path) ?? []))], [tabs]);
  const projectsOfTasks = useTaskStore((state) =>
    JSON.stringify(
      taskIds.map((id) => {
        const task = state.tasks.find((item) => item.id === id);
        return [id, task ? (task.projectId ?? "") : "?"];
      }),
    ),
  );
  const lookedUp = useTabTaskProjects((state) => state.projects);
  const known = useMemo(() => new Map(JSON.parse(projectsOfTasks) as Array<[string, string]>), [projectsOfTasks]);
  useEffect(() => {
    const missing = [...known].filter(([, project]) => project === "?").map(([id]) => id);
    if (missing.length > 0) useTabTaskProjects.getState().resolve(missing);
  }, [known]);
  useEffect(() => {
    const retry = () => useTabTaskProjects.getState().retryFailed();
    window.addEventListener("focus", retry);
    return () => window.removeEventListener("focus", retry);
  }, []);
  return useMemo(() => {
    const keys = new Map<string, string>();
    for (const tab of tabs) {
      const key = projectKeyForPath(tab.path, (id) => {
        const project = known.get(id);
        if (project === undefined || project === "?") return lookedUp[id];
        return project || null;
      });
      if (key) keys.set(tab.id, key);
    }
    return keys;
  }, [tabs, known, lookedUp]);
}

export function useTabProjectFilter<Chip extends { tab: TabDescriptor }>(
  tabs: readonly TabDescriptor[],
  allChips: readonly Chip[],
  activeChip: string | null,
) {
  const projectKeys = useTabProjectKeys(tabs);
  const projectFilter = useTabsStore((state) => state.projectFilter);
  const filterIsStale = projectFilterIsStale(
    projectFilter,
    allChips.map(({ tab }) => projectKeys.get(tab.id)),
  );
  useEffect(() => {
    if (filterIsStale) useTabsStore.getState().setProjectFilter(null);
  }, [filterIsStale]);

  const chips = useMemo(() => {
    if (!projectFilter) return allChips;
    const shown = chipsShownUnderFilter({
      chipIds: allChips.map(({ tab }) => tab.id),
      keys: projectKeys,
      filter: projectFilter,
      activeChip,
    });
    return allChips.filter(({ tab }) => shown.has(tab.id));
  }, [allChips, projectFilter, projectKeys, activeChip]);
  const shownChips = projectFilter ? chips.map(({ tab }) => tab.id).join("\n") : null;
  useEffect(() => {
    useTabsStore.getState().setShownChips(shownChips === null ? null : shownChips.split("\n").filter(Boolean));
    return () => useTabsStore.getState().setShownChips(null);
  }, [shownChips]);
  return { projectKeys, projectFilter, chips };
}
