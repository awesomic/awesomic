export interface RailProjectExpansionState {
  expandedProjectIds: ReadonlySet<string>;
  collapsedProjectIds: ReadonlySet<string>;
}

export function isRailProjectExpanded({
  projectId,
  active,
  hasQuery,
  expansion,
}: {
  projectId: string;
  active: boolean;
  hasQuery: boolean;
  expansion: RailProjectExpansionState;
}): boolean {
  if (hasQuery) return true;
  if (expansion.collapsedProjectIds.has(projectId)) return false;
  if (expansion.expandedProjectIds.has(projectId)) return true;
  return active;
}

export function toggleRailProjectExpansion(
  current: RailProjectExpansionState,
  projectId: string,
  currentlyExpanded: boolean,
): RailProjectExpansionState {
  const expandedProjectIds = new Set(current.expandedProjectIds);
  const collapsedProjectIds = new Set(current.collapsedProjectIds);

  if (currentlyExpanded) {
    expandedProjectIds.delete(projectId);
    collapsedProjectIds.add(projectId);
  } else {
    expandedProjectIds.add(projectId);
    collapsedProjectIds.delete(projectId);
  }

  return { expandedProjectIds, collapsedProjectIds };
}

export function expandRailProject(current: RailProjectExpansionState, projectId: string): RailProjectExpansionState {
  const expandedProjectIds = new Set(current.expandedProjectIds);
  const collapsedProjectIds = new Set(current.collapsedProjectIds);
  expandedProjectIds.add(projectId);
  collapsedProjectIds.delete(projectId);
  return { expandedProjectIds, collapsedProjectIds };
}
