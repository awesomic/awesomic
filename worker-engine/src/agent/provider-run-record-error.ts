/**
 * Studio could not record that a turn's provider is starting, so it did not
 * launch it (queue/runtime-server-replay-fence.ts records the run before launch).
 *
 * This is Studio's own failure, never provider output, so the personal-provider
 * sanitizer passes it through instead of flattening it to its generic copy: an
 * operator must be able to tell a ledger outage from a refused record. The
 * message carries a bounded summary of the underlying error — its class, its
 * code (a PostgreSQL SQLSTATE or a Node errno) and its message with absolute
 * paths, database addresses and user names removed, because the message is
 * persisted as the chat's error row — and the original stays on `cause` for
 * in-process inspection.
 */
export class ProviderRunRecordError extends Error {
  constructor(cause: unknown) {
    super(`Studio could not record that this turn's provider started, so it did not launch it (${summarize(cause)})`, {
      cause,
    });
    this.name = "ProviderRunRecordError";
  }
}

const MAX_CAUSE_MESSAGE_CHARS = 200;
const ABSOLUTE_PATH = /(?:^|(?<=[\s'"(=:]))\/[^\s'"()]+/g;
// Where the database lives and who it lets in: ECONNREFUSED 10.1.2.3:5432,
// getaddrinfo ENOTFOUND db.internal, password authentication failed for user "x".
const IPV4_WITH_PORT = /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g;
const UNRESOLVED_HOST = /\b(ENOTFOUND|EAI_AGAIN)\s+\S+/g;
const DATABASE_USER = /\b(user|role)\s+"[^"]*"/gi;

function summarize(error: unknown): string {
  const rawCode = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  const code = typeof rawCode === "string" || typeof rawCode === "number" ? ` ${rawCode}` : "";
  const message = (error instanceof Error ? error.message : String(error))
    .replace(ABSOLUTE_PATH, "<path>")
    .replace(IPV4_WITH_PORT, "<host>")
    .replace(UNRESOLVED_HOST, "$1 <host>")
    .replace(DATABASE_USER, '$1 "<user>"')
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_CAUSE_MESSAGE_CHARS);
  return `${errorClass(error)}${code}: ${message}`;
}

/** node-postgres names every `DatabaseError` "error"; its class is the useful label. */
function errorClass(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  return error.name && error.name !== "error" ? error.name : error.constructor.name;
}
