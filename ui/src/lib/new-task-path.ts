/**
 * Where a new task starts once the account has a chat: Recents. It opens on the greeting, the
 * starters and the prompt, with the user's latest chats right below. An account with no chat yet
 * starts on Explore (`EXPLORE_PATH`) instead — see `newChatPath` in `studio-home.ts`.
 */
export const NEW_TASK_PATH = "/recents";

/**
 * The Explore page: the photo, the prompt and the catalog (Skills, Apps, Made with Awesomic).
 * Reached from the Explore item and from flows that start in the catalog or in a first-visit
 * welcome. `/new` and `/new-task` stay as redirects to it for old links, bookmarks and the docs.
 */
export const EXPLORE_PATH = "/explore";

/** `?responsibility=human` keeps the composer on Human; availability only blocks sending. */
export const NEW_TASK_RESPONSIBILITY_PARAM = "responsibility";

/** The Explore composer opened for a task with a talent (Human mode and its task types live there). */
export const NEW_TALENT_TASK_PATH = `${EXPLORE_PATH}?${NEW_TASK_RESPONSIBILITY_PARAM}=human`;

/** The Explore page itself, including the legacy paths for the instant before their redirect. */
export function isExplorePath(pathname: string): boolean {
  return pathname === EXPLORE_PATH || pathname === "/new" || pathname === "/new-task";
}

/** The location state a "New task" button sends: the page scrolls to the top and focuses the prompt. */
export interface NewTaskNavigationState {
  newTask: true;
}

export function isNewTaskNavigationState(state: unknown): state is NewTaskNavigationState {
  return typeof state === "object" && state !== null && (state as { newTask?: unknown }).newTask === true;
}

/**
 * Options for a "New task" button. From its own destination (Recents, or Explore for an account
 * with no chat yet) it replaces the entry, so pressing it again
 * never stacks duplicate history; from anywhere else — Recents opened with a query, such as the
 * Chats list (`?in=chats`), included — it pushes, so Back returns there. Both ask for a fresh prompt.
 */
export function newTaskNavigation(currentPathname: string, currentSearch = "", destination = NEW_TASK_PATH) {
  const state: NewTaskNavigationState = { newTask: true };
  return {
    replace: currentPathname === destination && currentSearch === "",
    state,
    viewTransition: true,
  };
}
