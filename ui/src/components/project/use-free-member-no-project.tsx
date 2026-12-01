import type { ReactNode } from "react";
import { FreePlanNotice } from "@/components/team-plans/FreePlanNotice";
import { useFreePlanState } from "@/lib/team-plans/use-free-plan-state";

export interface FreeMemberNoProject {
  /** A Free member may still create a task (it waits On hold for a plan), but not a project. */
  freeMember: boolean;
  /** Placeholder inputs for `resolveComposerPlaceholder`. */
  placeholder: { createProjectDisabled: boolean; isOwner: boolean };
  /** Free plan notice, only for the dead end: no project to edit and none to create. */
  notice: ReactNode;
}

export function resolveFreeMemberNoProject(input: {
  free: boolean;
  isOwner: boolean;
  checkBilling: boolean;
  noEditableProjects: boolean;
}): Omit<FreeMemberNoProject, "notice"> & { showNotice: boolean } {
  // `projects.create` stays behind the plan guard.
  const freeMember = input.free && input.checkBilling;
  return {
    freeMember,
    placeholder: { createProjectDisabled: freeMember, isOwner: input.isOwner },
    showNotice: input.noEditableProjects && freeMember,
  };
}

/** What `/new` shows a Free member who has no project to edit: why they cannot start, and the way out. */
export function useFreeMemberNoProject(checkBilling: boolean, noEditableProjects: boolean): FreeMemberNoProject {
  const { free, isOwner } = useFreePlanState();
  const { showNotice, ...rest } = resolveFreeMemberNoProject({ free, isOwner, checkBilling, noEditableProjects });
  return { ...rest, notice: showNotice ? <FreePlanNotice isOwner={isOwner} className="mb-0" /> : null };
}
