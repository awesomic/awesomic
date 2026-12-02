/**
 * The "Assign to" roster: who on the viewer's team a task can go to, in the order and sections the
 * picker shows. Pure, so the ordering, search and preselect rules are tested without a browser.
 */
import { displayEmail } from "./display-email";

/** A member's access to the project the roster was read for. */
export type TeammateProjectAccess = "edit" | "view" | "none";

/** A member of the viewer's team a task can be assigned to, the viewer included. */
export interface Teammate {
  id: string;
  name: string;
  email: string;
  avatarUrl: string | null;
  jobTitle: string | null;
  /** The team group, or "Owner" / "Admin" for the people who have none. */
  department: string | null;
  /** The viewer's own row, shown as "You". */
  isViewer: boolean;
  /** A worker that does not report access yet reads as "edit", the rule before it did. */
  projectAccess: TeammateProjectAccess;
  /** When the viewer last assigned them a task (ISO), or null. */
  lastAssignedByMeAt: string | null;
}

export interface TeamRosterMember {
  id: string;
  name: string | null;
  email: string;
  role?: string;
  avatarUrl: string | null;
  jobTitle?: string | null;
  groupName?: string | null;
  lastAssignedByMeAt?: string | null;
  projectAccess?: TeammateProjectAccess;
}

const ROLE_DEPARTMENT: Record<string, string> = { owner: "Owner", admin: "Admin" };

function cleanText(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** The roster as assignable people, named by name or email; the viewer is kept and marked. */
export function toTeammates(members: readonly TeamRosterMember[], viewerId: string | null): Teammate[] {
  return members.map((member) => ({
    id: member.id,
    name: cleanText(member.name) ?? displayEmail(member.email) ?? "Teammate",
    email: member.email,
    avatarUrl: member.avatarUrl,
    jobTitle: cleanText(member.jobTitle),
    department: cleanText(member.groupName) ?? ROLE_DEPARTMENT[member.role ?? ""] ?? null,
    isViewer: member.id === viewerId,
    projectAccess: member.projectAccess ?? "edit",
    lastAssignedByMeAt: member.lastAssignedByMeAt ?? null,
  }));
}

/** The row's second line: "Title · Department", or the email when neither is known. */
export function teammateSubtitle(teammate: Teammate): string {
  const parts = [teammate.jobTitle, teammate.department].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : (displayEmail(teammate.email) ?? "");
}

function assignedAt(teammate: Teammate): number {
  const time = teammate.lastAssignedByMeAt ? Date.parse(teammate.lastAssignedByMeAt) : Number.NaN;
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

/** You first, then whoever you assigned most recently, then by name. */
export function compareTeammates(a: Teammate, b: Teammate): number {
  if (a.isViewer !== b.isViewer) return a.isViewer ? -1 : 1;
  const aAt = assignedAt(a);
  const bAt = assignedAt(b);
  if (aAt !== bAt) return bAt > aAt ? 1 : -1;
  return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
}

/** Case-insensitive match on name, email, title or department; a blank query matches everyone. */
export function teammateMatches(teammate: Teammate, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [teammate.name, teammate.email, teammate.jobTitle, teammate.department].some((field) =>
    field?.toLowerCase().includes(needle),
  );
}

export interface TeammateSections {
  /** People who can edit the project. */
  inProject: Teammate[];
  /** Everyone else: addable by a project owner, otherwise shown disabled. */
  notInProject: Teammate[];
}

export function teammateSections(teammates: readonly Teammate[], query = ""): TeammateSections {
  const matching = teammates.filter((teammate) => teammateMatches(teammate, query)).sort(compareTeammates);
  return {
    inProject: matching.filter((teammate) => teammate.projectAccess === "edit"),
    notInProject: matching.filter((teammate) => teammate.projectAccess !== "edit"),
  };
}

/**
 * Who Human mode starts on: the person in the project you assigned most recently. Yourself only when
 * you were the last one you assigned; nobody when you have never assigned anyone here.
 */
export function defaultTeammatePick(teammates: readonly Teammate[]): Teammate | null {
  let best: Teammate | null = null;
  for (const teammate of teammates) {
    if (teammate.projectAccess !== "edit" || assignedAt(teammate) === Number.NEGATIVE_INFINITY) continue;
    if (!best || assignedAt(teammate) > assignedAt(best)) best = teammate;
  }
  return best;
}

/** What a pick means for Send in this project. */
export type TeammatePickAccess = { kind: "ready" } | { kind: "will-add" } | { kind: "blocked"; reason: string };

export function teammatePickAccess(
  teammate: Teammate,
  viewerCanAddToProject: boolean,
  projectName: string,
): TeammatePickAccess {
  if (teammate.projectAccess === "edit") return { kind: "ready" };
  if (viewerCanAddToProject) return { kind: "will-add" };
  return {
    kind: "blocked",
    reason: `${firstName(teammate)} isn't in ${projectName}. Ask the project owner to add them, or pick someone else.`,
  };
}

/** The line over the composer when sending will give the assignee edit access to the project. */
export function teammateAddToProjectHint(assignee: Pick<Teammate, "name" | "isViewer">, projectName: string): string {
  return `${firstName(assignee)} will get edit access to ${projectName}.`;
}

export function firstName(teammate: Pick<Teammate, "name" | "isViewer">): string {
  if (teammate.isViewer) return "You";
  return teammate.name.includes("@") ? teammate.name : (teammate.name.split(/\s+/)[0] ?? teammate.name);
}

/** A project's roster as read for one viewer, kept for the session so switching back is instant. */
export interface CachedTeamRoster {
  teammates: readonly Teammate[];
  viewerCanAddToProject: boolean;
}

const rosterCache = new Map<string, CachedTeamRoster>();

export function teamRosterCacheKey(teamId: string, viewerId: string | null, projectId: string | null): string {
  return `${teamId}:${viewerId ?? ""}:${projectId ?? ""}`;
}

export const readCachedTeamRoster = (key: string) => rosterCache.get(key);
export const writeCachedTeamRoster = (key: string, roster: CachedTeamRoster) => rosterCache.set(key, roster);

/** Drops every cached roster for `projectId`: after an assignment, access and "last assigned" have changed. */
export function invalidateTeamRoster(projectId: string): void {
  for (const key of rosterCache.keys()) if (key.endsWith(`:${projectId}`)) rosterCache.delete(key);
}

/** Drops every cached project roster of `teamId` (or of every team): who is on the team changed. */
export function clearCachedTeamRosters(teamId?: string): void {
  if (teamId === undefined) {
    rosterCache.clear();
    return;
  }
  for (const key of rosterCache.keys()) if (key.startsWith(`${teamId}:`)) rosterCache.delete(key);
}
