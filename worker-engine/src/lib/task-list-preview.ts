/**
 * Size bounds for the preview text the task-list projection ships to clients.
 *
 * The list is a *preview* surface: the UI renders at most 80 characters of a
 * task's brief (`ui/src/lib/task-title.ts` MAX_TITLE_LENGTH) inside a
 * single clamped line, and uses it as a search haystack otherwise. Shipping the
 * complete first message instead cost us a production outage — one account's
 * briefs summed to ~2.4M characters, which overflowed the browser's 5 MB
 * localStorage budget and crashed the app on every chat open.
 *
 * The sibling preview field in the same projection, `last_message`, has always
 * been capped this way. `brief` was not; these constants keep both honest.
 *
 * This is a projection bound only. The agent reads the user's full, untruncated
 * request through its own query (`loadTaskBrief` in
 * `src/agent/workspace-seed.ts`), which this must never affect.
 */

/**
 * Max characters of `brief` returned by the task-list projection.
 *
 * Deliberately larger than the 80 the UI finally renders: the client runs
 * `stripHtml(stripCodeFence(...))` *before* slicing, so a brief that opens with
 * a code fence or an HTML document needs headroom or its title degrades to
 * markup. 500 keeps the worst observed account (354 tasks) near 0.35 MB.
 */
export const TASK_BRIEF_PREVIEW_MAX_CHARS = 500;

/** Max characters of `last_message` returned by the task-list projection. */
export const TASK_LAST_MESSAGE_PREVIEW_MAX_CHARS = 200;

/**
 * Wraps a SQL text expression in the projection's preview cap.
 *
 * Returning SQL rather than truncating in TypeScript keeps the bound on the
 * database side, so a 2 MB message never crosses the wire in the first place.
 */
export function briefPreviewSql(expression: string): string {
  return `left(${expression}, ${TASK_BRIEF_PREVIEW_MAX_CHARS})`;
}

/** As `briefPreviewSql`, for the adjacent `last_message` preview column. */
export function lastMessagePreviewSql(expression: string): string {
  return `left(${expression}, ${TASK_LAST_MESSAGE_PREVIEW_MAX_CHARS})`;
}
