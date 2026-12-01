/**
 * Logging helpers for MCP servers that talk JSON-RPC over stdio.
 *
 * stdout is reserved for the MCP protocol framing; any line written to
 * stdout that is not a well-formed JSON-RPC envelope corrupts the stream
 * and the parent process drops or hangs the tool call. These helpers
 * route every level (info / warn / error) to stderr so callers can log freely
 * from tool handlers without breaking transport. Info writes directly to the
 * stream because console.error-based observability classifies it as an error;
 * warn and error remain console.error-backed.
 *
 * Used by mcp-imagegen.ts (and any future MCP wrapper that needs the
 * same guarantee). The shared logger.ts in worker-engine/src/shared
 * writes info/debug to stdout, which would corrupt MCP framing — do
 * not swap these for createLogger() inside MCP server processes.
 */

export function info(message: string, extra: Record<string, unknown> = {}): void {
  process.stderr.write(`${JSON.stringify({ level: "info", msg: message, ...extra })}\n`);
}

export function warn(message: string, extra: Record<string, unknown> = {}): void {
  console.error(JSON.stringify({ level: "warn", msg: message, ...extra }));
}

export function error(message: string, extra: Record<string, unknown> = {}): void {
  console.error(JSON.stringify({ level: "error", msg: message, ...extra }));
}

/**
 * Truncate an Error.stack to a budget so log lines stay legible.
 * V8 stack traces commonly run 1-3 KB; the leading 500 chars cover the
 * frames that identify the call site without spamming the log.
 * The stack's first line repeats the error message, which can hold a raw
 * provider body; only the error name and frames are kept, so callers log the
 * message separately in its sanitized form.
 * Returns undefined for non-Error inputs so the caller can omit the field.
 */
export function truncatedStack(err: unknown, budget = 500): string | undefined {
  if (!(err instanceof Error) || err.stack === undefined) return undefined;
  // The stack opens with `<name>: <message>`; drop exactly that header so a
  // message that itself looks like a frame line cannot survive. When the name
  // was changed after the stack was built, fall back to the first frame line.
  const header = `${err.name}: ${err.message}`;
  const firstFrame = err.stack.startsWith(header) ? header.length : err.stack.search(/\n\s+at /);
  const frames = firstFrame === -1 ? "" : err.stack.slice(firstFrame);
  return `${err.name}${frames}`.slice(0, budget);
}

const SHAPE_MAX_DEPTH = 4;
const SHAPE_MAX_KEYS = 30;
const SHAPE_MAX_KEY_CHARS = 64;

/**
 * The shape of a parsed provider body for a log line: object keys, value
 * types, string and array lengths — never a value. A provider body can hold
 * multi-MB image bytes, an echo of the prompt, or a signed URL; its shape is
 * what tells a malformed answer from an error envelope. Arrays show their
 * length and first item; depth, key count and key length are bounded.
 */
export function describeShape(value: unknown, depth = 0): unknown {
  if (value === null) return "null";
  if (typeof value === "string") return `string(${value.length})`;
  if (typeof value !== "object") return typeof value;
  if (Array.isArray(value)) {
    if (value.length === 0 || depth >= SHAPE_MAX_DEPTH) return `array(${value.length})`;
    return { [`array(${value.length})`]: describeShape(value[0], depth + 1) };
  }
  if (depth >= SHAPE_MAX_DEPTH) return "object";
  const entries = Object.entries(value);
  const shape: Record<string, unknown> = Object.fromEntries(
    entries
      .slice(0, SHAPE_MAX_KEYS)
      .map(([key, child]) => [key.slice(0, SHAPE_MAX_KEY_CHARS), describeShape(child, depth + 1)]),
  );
  if (entries.length > SHAPE_MAX_KEYS) shape["…"] = `${entries.length - SHAPE_MAX_KEYS} more keys`;
  return shape;
}
