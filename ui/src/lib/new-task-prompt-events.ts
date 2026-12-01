export const NEW_TASK_PROMPT_FILL_EVENT = "new-task-prompt-fill";
export const NEW_TASK_PROMPT_FOCUS_EVENT = "focus-new-task-prompt";
export const NEW_TASK_PROMPT_FOCUS_REQUESTED_EVENT = "new-task-prompt-focus-requested";
export const NEW_TASK_MODEL_PICK_EVENT = "new-task-model-pick";

export interface NewTaskModelPick {
  provider: string;
  model: string;
}

export function dispatchNewTaskPromptFill(text: string, target: EventTarget = window): void {
  target.dispatchEvent(new CustomEvent(NEW_TASK_PROMPT_FILL_EVENT, { detail: { text } }));
}

export function dispatchNewTaskPromptFocus(target: EventTarget = window): void {
  target.dispatchEvent(new CustomEvent(NEW_TASK_PROMPT_FOCUS_EVENT));
}

/** How long an unclaimed focus request stays valid: long enough for a lazily loaded page to mount on a slow link. */
const FOCUS_REQUEST_TTL_MS = 10_000;
let focusRequestedAt: number | null = null;
let focusRequestDestination: string | null = null;

/**
 * Asks the New chat page to focus its prompt. A tab opened from the "+" launcher carries no navigation
 * state and its page may still be loading, so the request waits for the page to claim it when it mounts
 * (`consumeNewTaskPromptFocusRequest`). A page already on screen claims it at once from the event this
 * dispatches, which leaves nothing behind to refocus on a later visit. `destination` is the page the launcher
 * opened, so the request stays with it even if the answer to "where does New chat open" changes meanwhile.
 */
export function requestNewTaskPromptFocus(
  now = Date.now(),
  target: EventTarget | null = typeof window === "undefined" ? null : window,
  destination: string | null = null,
): void {
  focusRequestedAt = now;
  focusRequestDestination = destination;
  target?.dispatchEvent(new CustomEvent(NEW_TASK_PROMPT_FOCUS_REQUESTED_EVENT));
}

/** The page the waiting request was made for, or null when it named none. */
export function newTaskPromptFocusRequestDestination(): string | null {
  return focusRequestDestination;
}

/** Whether a fresh request is waiting, without claiming it: a page can decide how to start before it mounts. */
export function hasNewTaskPromptFocusRequest(now = Date.now()): boolean {
  return focusRequestedAt !== null && now - focusRequestedAt <= FOCUS_REQUEST_TTL_MS;
}

/** True once per request, and only while it is fresh. */
export function consumeNewTaskPromptFocusRequest(now = Date.now()): boolean {
  const requested = focusRequestedAt;
  focusRequestedAt = null;
  return requested !== null && now - requested <= FOCUS_REQUEST_TTL_MS;
}

/** A starter chip's prompt: fill the composer, then focus it once the fill has rendered. */
export function fillAndFocusNewTaskPrompt(text: string, target: EventTarget = window): void {
  dispatchNewTaskPromptFill(text, target);
  setTimeout(() => dispatchNewTaskPromptFocus(target), 0);
}

export function dispatchNewTaskModelPick(pick: NewTaskModelPick, target: EventTarget = window): void {
  target.dispatchEvent(new CustomEvent(NEW_TASK_MODEL_PICK_EVENT, { detail: pick }));
}

export function readNewTaskPromptFillText(event: Event): string | null {
  const detail = (event as CustomEvent<unknown>).detail;
  if (!detail || typeof detail !== "object") return null;
  const text = (detail as { text?: unknown }).text;
  return typeof text === "string" ? text : null;
}

export function readNewTaskModelPick(event: Event): NewTaskModelPick | null {
  const detail = (event as CustomEvent<unknown>).detail;
  if (!detail || typeof detail !== "object") return null;
  const { provider, model } = detail as { provider?: unknown; model?: unknown };
  return typeof provider === "string" && provider.length > 0 && typeof model === "string" && model.length > 0
    ? { provider, model }
    : null;
}
