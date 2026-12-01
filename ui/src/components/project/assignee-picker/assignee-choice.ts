import type { WorkItemAssignee } from "@/api/work-items";
import type { Teammate } from "@/lib/teammate-roster";

export interface AssigneePickOptions {
  addToProject: boolean;
  useTalentBrief: boolean;
}
/** Fail closed while access is loading and for people the viewer cannot add. */
export function teammateAssigneeChoice(
  member: Teammate,
  accessKnown: boolean,
  canAdd: boolean,
): { value: WorkItemAssignee; options: AssigneePickOptions } | null {
  if (!accessKnown || (member.projectAccess !== "edit" && !canAdd)) return null;
  return {
    value: { kind: "person", userId: member.id },
    options: { addToProject: member.projectAccess !== "edit", useTalentBrief: false },
  };
}
