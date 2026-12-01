export const PROJECTS_FILTER_KEYS = ["all", "mine", "team"] as const;

export type ProjectsFilterValue = (typeof PROJECTS_FILTER_KEYS)[number];

export const PROJECTS_FILTER_LABELS: Record<ProjectsFilterValue, string> = {
  all: "All projects",
  mine: "My projects",
  team: "Team",
};
