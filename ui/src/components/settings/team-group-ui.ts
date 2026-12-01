import type { ViewerScope } from "@/api/teams";

/** The Group picker's value for "no group" (a Select item cannot carry an empty value). */
export const NO_GROUP = "none";

/** What a group's members see, as the owner picks it. Order is the picker's. */
export const VIEWER_SCOPE_OPTIONS: ReadonlyArray<{ value: ViewerScope; label: string }> = [
  { value: "all", label: "Everything in the team" },
  { value: "team", label: "The team's shared work" },
  { value: "own", label: "Only their own and what's shared with them" },
];

export function viewerScopeLabel(scope: ViewerScope): string {
  return VIEWER_SCOPE_OPTIONS.find((option) => option.value === scope)?.label ?? scope;
}

/** One line under a picker: what a member of a group with this rule sees. */
export function viewerScopeSummary(scope: ViewerScope): string {
  switch (scope) {
    case "all":
      return "Sees everything in the team, private projects included (without editing them).";
    case "team":
      return "Sees the team's shared work, like every member without a group.";
    case "own":
      return "Sees only their own work and what is shared with them — not teammates, their chats or the team's keys.";
  }
}

/** The group signup link people open, from a group's join code. */
export function groupJoinUrl(joinCode: string, origin = window.location.origin): string {
  return `${origin}/join/${joinCode}`;
}
