import { displayEmail } from "./display-email";
export interface RecentsFilterMember {
  id: string;
  name: string;
}

export interface RecentsTeamMemberLike {
  id: string;
  name: string | null;
  email: string;
}

export interface RecentsTaskCreatorLike {
  createdBy: string | null;
  creatorName: string | null;
}

export function buildRecentsTeamFilterMembers({
  currentUserId,
  members,
  tasks,
}: {
  currentUserId: string | null | undefined;
  members: readonly RecentsTeamMemberLike[];
  tasks: readonly RecentsTaskCreatorLike[];
}): RecentsFilterMember[] {
  const realMembers = members
    .filter((member) => member.id !== currentUserId)
    .map((member) => ({
      id: member.id,
      name: member.name?.trim() || displayEmail(member.email)?.split("@")[0] || "Team member",
    }));

  if (realMembers.length > 0) return realMembers;

  const creators = new Map<string, string>();
  for (const task of tasks) {
    if (!task.createdBy || task.createdBy === currentUserId || creators.has(task.createdBy)) continue;
    creators.set(task.createdBy, task.creatorName?.trim() || "Team member");
  }

  return [...creators.entries()].map(([id, name]) => ({ id, name }));
}
