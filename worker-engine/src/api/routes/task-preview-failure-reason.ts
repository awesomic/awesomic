// worker-engine/src/api/routes/task-preview-failure-reason.ts
//
// Non-sensitive classification of a swallowed preview-backfill failure.
//
// Extracted from task-preview-backfill.ts: that route is past the AGENTS.md
// large-file threshold, and this is a self-contained, pure concern with no
// dependency on the route's orchestration. Pure in, pure out — which is also
// why it is worth owning its own focused test.

/**
 * Closed set of preview-failure categories. Every value here is a literal in
 * this file, so the emitted classification can never carry caller data no matter
 * what an error contains. Anything unrecognised collapses to `other`.
 */
const PREVIEW_FAILURE_CATEGORIES = [
  "missing_file",
  "permission_denied",
  "timeout",
  "network",
  "disk_full",
  "not_a_directory",
  "too_many_files",
  "aborted",
  "type_error",
  "range_error",
  "syntax_error",
  "non_error_throw",
  "other",
] as const;
export type PreviewFailureCategory = (typeof PREVIEW_FAILURE_CATEGORIES)[number];

/** Node `errno` codes are code-controlled constants, so mapping them is safe. */
const PREVIEW_FAILURE_BY_ERRNO: Readonly<Record<string, PreviewFailureCategory>> = {
  ENOENT: "missing_file",
  EACCES: "permission_denied",
  EPERM: "permission_denied",
  ETIMEDOUT: "timeout",
  ECONNREFUSED: "network",
  ECONNRESET: "network",
  ENOTFOUND: "network",
  EPIPE: "network",
  ENOSPC: "disk_full",
  ENOTDIR: "not_a_directory",
  EISDIR: "not_a_directory",
  EMFILE: "too_many_files",
  ENFILE: "too_many_files",
  ABORT_ERR: "aborted",
};

/** Error subclasses carry their category in the class itself, not in the text. */
const PREVIEW_FAILURE_BY_ERROR_NAME: Readonly<Record<string, PreviewFailureCategory>> = {
  TypeError: "type_error",
  RangeError: "range_error",
  SyntaxError: "syntax_error",
  AbortError: "aborted",
  TimeoutError: "timeout",
};

/**
 * Classify a swallowed preview failure into a closed category, and report how
 * long its message was — never the message itself.
 *
 * Two earlier versions of this were wrong in opposite directions, and both are
 * worth remembering. The first logged `${error.name}: ${message.slice(0, 120)}`:
 * preview source resolution and capture surface task-controlled paths, URLs and
 * provider text, so a secret at the START of a message reached operational logs
 * in full up to the truncation point — and the test meant to catch that asserted
 * only that the WHOLE secret was absent, which truncation makes trivially true
 * (measured: a 484-character secret leaked 96 characters while the test passed).
 * The second removed the message entirely but classified nothing, so both
 * production paths reported a bare `Error` and stayed indistinguishable.
 *
 * This keeps the safety of the second with the usefulness of the first: the
 * category comes from a Node `errno` or an `Error` subclass — both
 * code-controlled constants — and is looked up in a closed table, so an
 * attacker-chosen `code` or `name` cannot pass through. `chars` still separates
 * a silent failure from a noisy one.
 */
/**
 * The tables are ordinary objects, so `TABLE[key]` also reaches `Object.prototype`.
 * `error.code = "constructor"` returned the `Object` constructor and put its source
 * text straight into the log — `function Object() { [native code] } (1 chars)` — which
 * is neither a closed category nor free of caller influence, since `code` and `name`
 * are both attacker-settable. Own properties only.
 */
function lookupCategory(
  table: Readonly<Record<string, PreviewFailureCategory>>,
  key: string,
): PreviewFailureCategory | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

export function previewFailureCategory(error: unknown): PreviewFailureCategory {
  // `instanceof` is inside the guard too: it invokes [[GetPrototypeOf]], which a
  // Proxy can trap and throw from. Every operation that touches the thrown value
  // — prototype lookup and property reads alike — must be protected, because
  // this runs inside a catch that must not re-throw.
  try {
    if (!(error instanceof Error)) return "non_error_throw";
    const errno = (error as { code?: unknown }).code;
    if (typeof errno === "string") {
      const byErrno = lookupCategory(PREVIEW_FAILURE_BY_ERRNO, errno);
      if (byErrno) return byErrno;
    }
    return lookupCategory(PREVIEW_FAILURE_BY_ERROR_NAME, error.name) ?? "other";
  } catch {
    return "other";
  }
}

/**
 * Length of the failure's message, without coercing arbitrary objects.
 *
 * `String(value)` is not safe here. A thrown value need not be stringifiable:
 * `Object.create(null)` has no `Symbol.toPrimitive` and throws `No default
 * value`, and an object with a throwing `toString` throws whatever it likes.
 * Both were measured. Coercing inside a catch block meant the formatter could
 * throw, the throw escaped `maybeBackfillTaskPreview`, and the fail-open
 * contract this warning exists to serve was defeated — no
 * `task_preview_backfill_failed` at all.
 *
 * Only primitives are measured directly; anything else reports 0 rather than
 * being coerced. The size is a diagnostic nicety, never worth a throw.
 */
function previewFailureMessageLength(error: unknown): number {
  try {
    // `message` is a writable data property, so `instanceof Error` says nothing
    // about its type. `err.message = { length: "…" }` puts caller-controlled text
    // straight into the warning — measured, and it even closes the parenthesis to
    // forge a plausible line. Measure a real string or report nothing.
    if (error instanceof Error) return typeof error.message === "string" ? error.message.length : 0;
    if (typeof error === "string") return error.length;
    if (error === null || error === undefined) return 0;
    if (typeof error === "object" || typeof error === "function") return 0;
    // Remaining primitives (number, boolean, bigint, symbol) stringify safely.
    return String(error).length;
  } catch {
    return 0;
  }
}

/**
 * Never throws: it runs inside a catch whose whole purpose is to fail open.
 *
 * The helpers above guard every operation they perform on the thrown value, but
 * this outer catch is deliberate belt-and-braces rather than redundancy. Four
 * review rounds on this function each found one more way a hostile thrown value
 * could throw — coercion, a property getter, then `instanceof` via a
 * `getPrototypeOf` trap — and each time the fix was to enumerate one more
 * hazard. Enumeration keeps losing. This makes the contract structural: whatever
 * a future thrown value does, the caller still gets a string and still warns.
 */
export function previewFailureReason(error: unknown): string {
  try {
    // The length helper is typed `number`, but it reads a property off a hostile
    // value, and a type is not a runtime guarantee. Enumerating hazards inside it
    // has now lost five rounds running, so the size is re-checked here instead:
    // whatever comes back, only a plain non-negative integer can reach the log.
    const measured: unknown = previewFailureMessageLength(error);
    const chars = typeof measured === "number" && Number.isSafeInteger(measured) && measured >= 0 ? measured : 0;
    return `${previewFailureCategory(error)} (${chars} chars)`;
  } catch {
    return "other (0 chars)";
  }
}
