import type { TaskPerson } from "../api/types";

/**
 * A task a person assigned (`POST /teammate-tasks`) is a person's work with a group
 * chat, not an agent run. These helpers answer, from whatever the task row carries,
 * who is on it, which of them the viewer is, and who the viewer is talking to.
 *
 * Every input is optional: a worker that predates the assignee fields omits them,
 * and the list row carries only the assignee plus the creator's id and name.
 */
export interface AssignedTaskSource {
  assignedTo?: string | null | undefined;
  assignee?: TaskPerson | null | undefined;
  createdBy?: string | null | undefined;
  creatorName?: string | null | undefined;
  createdByUser?: TaskPerson | null | undefined;
}

export type AssignedTaskViewerRole = "assignee" | "creator" | "both" | "observer";

export interface AssignedTaskPeople {
  /** Null when the assignee left the team: the task is still a person's, "Unassigned". */
  assignee: TaskPerson | null;
  creator: TaskPerson | null;
  viewerRole: AssignedTaskViewerRole;
  /** The one other person the viewer talks to, or null for a group or a self-assigned task. */
  counterpart: TaskPerson | null;
}

/** True for any task a person assigned, even one whose assignee has since left. */
export function isAssignedTask(source: AssignedTaskSource | null | undefined): boolean {
  return Boolean(source && (source.assignedTo || source.assignee));
}

export function resolveAssignedTaskPeople(
  sources: ReadonlyArray<AssignedTaskSource | null | undefined>,
  viewerId: string | null,
): AssignedTaskPeople | null {
  const present = sources.filter((source): source is AssignedTaskSource => Boolean(source));
  if (!present.some(isAssignedTask)) return null;
  const assignee = firstDefined(present.map((source) => source.assignee)) ?? null;
  const creatorId = firstDefined(present.map((source) => source.createdByUser?.id ?? source.createdBy)) ?? null;
  const creatorUser = firstDefined(present.map((source) => source.createdByUser)) ?? null;
  const creatorName = firstDefined(present.map((source) => source.creatorName)) ?? null;
  const creator: TaskPerson | null =
    creatorUser ?? (creatorId ? { id: creatorId, name: creatorName, avatarUrl: null } : null);
  const isAssignee = viewerId !== null && assignee?.id === viewerId;
  const isCreator = viewerId !== null && creator?.id === viewerId;
  const viewerRole: AssignedTaskViewerRole =
    isAssignee && isCreator ? "both" : isAssignee ? "assignee" : isCreator ? "creator" : "observer";
  const counterpart = viewerRole === "assignee" ? creator : viewerRole === "creator" ? assignee : null;
  return { assignee, creator, viewerRole, counterpart };
}

function firstDefined<T>(values: ReadonlyArray<T | null | undefined>): T | undefined {
  for (const value of values) if (value !== null && value !== undefined && value !== "") return value;
  return undefined;
}

/** A person's first name, for one-line copy ("Message Daria…"). */
export function personFirstName(person: TaskPerson | null | undefined, fallback = "Teammate"): string {
  const name = person?.name?.trim();
  if (!name) return fallback;
  return name.split(/\s+/)[0] ?? name;
}

/** The two names in the header line: "Assigned to <to> · from <from>". */
export interface AssignedTaskHeadlineParts {
  to: string;
  /** Null on a self-assigned task, which says "Assigned to you" once. */
  from: string | null;
}

/**
 * The header's names, the viewer called "you". `short` keeps first names for a
 * phone's single line, so the line keeps its meaning and only a name truncates.
 */
export function assignedTaskHeadlineParts(
  people: AssignedTaskPeople,
  viewerId: string | null,
  short = false,
): AssignedTaskHeadlineParts {
  const label = (person: TaskPerson | null): string => {
    if (person && viewerId !== null && person.id === viewerId) return "you";
    return short ? personFirstName(person, "a teammate") : person?.name?.trim() || "a teammate";
  };
  if (people.viewerRole === "both") return { to: "you", from: null };
  return { to: people.assignee ? label(people.assignee) : "no one", from: label(people.creator) };
}

/** The header line as one string, for tooltips and assistive tech. */
export function assignedTaskHeadline(people: AssignedTaskPeople, viewerId: string | null): string {
  const { to, from } = assignedTaskHeadlineParts(people, viewerId);
  return from ? `Assigned to ${to} · from ${from}` : `Assigned to ${to}`;
}

/** What the Message composer invites: the one other person, the team, or a note to self. */
export function assignedTaskMessagePlaceholder(people: AssignedTaskPeople): string {
  if (people.viewerRole === "both") return "Add a note…";
  if (people.counterpart) return `Message ${personFirstName(people.counterpart)}…`;
  return "Message the team…";
}

/** The line beside the mode switch: who a message reaches, and that the agent stays out of it. */
export function assignedTaskMessageHint(people: AssignedTaskPeople): string {
  if (people.viewerRole === "both") return "Only people see notes. The agent stays out.";
  if (people.counterpart) return `${personFirstName(people.counterpart)} gets notified. The agent stays out.`;
  return "Everyone on this task gets notified. The agent stays out.";
}

/** Done is the task's own status, set by a person; everything else is Active. */
export function assignedTaskIsDone(status: string | null | undefined): boolean {
  return status === "completed";
}

/** Only the two people on the task move it between Active and Done. */
export function canChangeAssignedTaskStatus(people: AssignedTaskPeople): boolean {
  return people.viewerRole !== "observer";
}

/**
 * The face a list row of an assigned task leads with instead of the agent's logo:
 * the other person for the creator or the assignee, the assignee for anyone else
 * and on a self-assigned task. The label says why that face is there.
 */
export function assignedTaskRowLead(
  source: AssignedTaskSource,
  viewerId: string | null,
): { id: string | null; name: string | null; avatarUrl: string | null; label: string } | null {
  const people = resolveAssignedTaskPeople([source], viewerId);
  if (!people) return null;
  const person = people.counterpart ?? people.assignee ?? people.creator;
  const name = person?.name?.trim() || null;
  const label =
    people.viewerRole === "assignee"
      ? `From ${name ?? "a teammate"}`
      : people.assignee
        ? `Assigned to ${people.viewerRole === "both" ? "you" : (people.assignee.name?.trim() ?? "a teammate")}`
        : "Unassigned";
  return { id: person?.id ?? null, name, avatarUrl: person?.avatarUrl ?? null, label };
}

export type AssignedComposerMode = "message" | "agent";

/**
 * The composer mode on a task page: an assigned task talks to people unless the
 * viewer asked for the agent; every other task only ever talks to the agent.
 */
export function resolveAssignedComposerMode(assigned: boolean, requested: AssignedComposerMode): AssignedComposerMode {
  return assigned ? requested : "agent";
}
