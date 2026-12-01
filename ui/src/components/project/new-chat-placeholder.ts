export interface ComposerPlaceholderState {
  mobileComposer: boolean;
  composerFocused: boolean;
  voiceBusy: boolean;
  noEditableProjects: boolean;
  /** This person may not create a project (a Free member): the create entry is greyed out. */
  createProjectDisabled: boolean;
  /** This person owns the team, so the way out is a plan they buy, not an owner they ask. */
  isOwner?: boolean;
  /** Talent mode: the text goes to a person, not the Agent. */
  talent: boolean;
  /** The current rotating desktop example (PROMPT_EXAMPLES[i]). */
  rotatingExample: string;
}

export function hasConfirmedNoEditableProjects(input: {
  editableProjectCount: number;
  projectsLoading: boolean;
  projectsFetched: boolean;
}): boolean {
  return input.projectsFetched && !input.projectsLoading && input.editableProjectCount === 0;
}

/**
 * Resolve the composer placeholder. The blank-on-focus behavior is scoped to the
 * mobile composer so the desktop composer keeps its rotating prompt examples on
 * focus (they should only clear once the user types), preserving the desktop
 * contract.
 */
export function resolveComposerPlaceholder(state: ComposerPlaceholderState): string {
  if ((state.mobileComposer && state.composerFocused) || state.voiceBusy) return "";
  if (state.noEditableProjects) {
    if (!state.createProjectDisabled) return "Create a project to start your first chat";
    // An owner cannot ask their team owner for a project — they are the owner.
    // The notice beside the composer points them at Plans & pricing, so the
    // placeholder names the same way out instead of the impossible one.
    return state.isOwner
      ? "You need a project to start. Open Plans & pricing to add a plan."
      : "You need a project to start. Ask your team owner for one, or for a plan.";
  }
  if (state.talent) return "Describe the task for your human…";
  if (state.mobileComposer) return "Write to Agent…";
  return state.rotatingExample;
}
