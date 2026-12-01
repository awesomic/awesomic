import * as v from "valibot";
import { STORAGE_KEYS } from "../lib/storage-keys";
import { camelToSnake, snakeToCamel } from "./case";
import { API_BASE, ApiError, bodyIntegrityHeaders, reportUnauthorized } from "./client";

/**
 * A planning request watched while it runs (#4710). The planner has no
 * deadline, so `brief/start`, `brief/answer` and `brief/retry` are asked as an
 * event stream: the server sends the model's summarized thinking as it arrives,
 * then "writing", then the request's own answer as the `result` event. That
 * answer is read exactly like a JSON response: snake_case to camelCase, then
 * the caller's schema. A non-2xx result throws the same `ApiError` `request` would,
 * a 401 included (it reports the ended session the same way), and the body
 * carries the same integrity hash.
 *
 * No client timeout: the stream ends when the planner does.
 */

/** What the person watches while the planner works. */
export type PlannerProgress = { type: "thinking"; text: string } | { type: "writing" };
export type PlannerProgressListener = (event: PlannerProgress) => void;

const ProgressSchema = v.union([
  v.object({ type: v.literal("thinking"), text: v.string() }),
  v.object({ type: v.literal("writing") }),
]);
const ResultSchema = v.object({ status: v.number(), body: v.unknown() });

interface SseFrame {
  event: string;
  data: string;
}

/** Splits buffered text into complete frames; the rest waits for the next chunk. */
export function takeSseFrames(buffer: string): { frames: SseFrame[]; rest: string } {
  const parts = buffer.split(/\r?\n\r?\n/);
  const rest = parts.pop() ?? "";
  const frames: SseFrame[] = [];
  for (const part of parts) {
    let event = "message";
    const data: string[] = [];
    for (const line of part.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
    if (data.length > 0) frames.push({ event, data: data.join("\n") });
  }
  return { frames, rest };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** The `ApiError` for a refused request; a 401 asks the session check first, as `request()` does. */
async function refusal(path: string, status: number, body: unknown): Promise<ApiError> {
  const error = new ApiError({ status, body });
  if (status === 401) {
    const message = await reportUnauthorized(path);
    if (message) error.message = message;
  }
  return error;
}

function parseResult<T>(schema: v.GenericSchema<unknown, T>, status: number, body: unknown): T {
  const parsed = v.safeParse(schema, body);
  if (!parsed.success) throw new ApiError({ kind: "schema_mismatch", status, issues: parsed.issues, received: body });
  return parsed.output;
}

/** Reads one planning request as an event stream, calling `onProgress` until its result arrives. */
export async function streamPlannerRequest<T>(
  path: string,
  options: {
    body?: Record<string, unknown>;
    schema: v.GenericSchema<unknown, T>;
    /** Extra request headers, e.g. the plan version the caller reads. */
    headers?: Record<string, string>;
    onProgress?: PlannerProgressListener;
    signal?: AbortSignal;
  },
): Promise<T> {
  const body = JSON.stringify(camelToSnake(options.body ?? {}));
  const headers: Record<string, string> = {
    ...options.headers,
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    ...(await bodyIntegrityHeaders(body)),
  };
  const token = localStorage.getItem(STORAGE_KEYS.authToken);
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    credentials: "include",
    headers,
    body,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  // A refusal before the stream opened (the gate, a malformed body) is a plain JSON error,
  // and a server that answered without streaming answered plain JSON: both are read as `request` would.
  const streamed = (response.headers.get("Content-Type") ?? "").includes("text/event-stream");
  if (!response.ok || !response.body || !streamed) {
    const text = await response.text().catch(() => "");
    const answer = snakeToCamel<unknown>(parseJson(text));
    if (!response.ok) throw await refusal(path, response.status, answer);
    return parseResult(options.schema, response.status, answer);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    // The last read flushes the decoder: a character split across the final chunks is kept whole.
    buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
    // At the end, a frame without its closing blank line is still a frame.
    const { frames, rest } = takeSseFrames(done ? `${buffer}\n\n` : buffer);
    buffer = rest;
    for (const frame of frames) {
      if (frame.event === "progress") {
        const progress = v.safeParse(ProgressSchema, parseJson(frame.data));
        if (progress.success) options.onProgress?.(progress.output);
      } else if (frame.event === "result") {
        const result = v.safeParse(ResultSchema, parseJson(frame.data));
        if (!result.success) throw new ApiError({ status: 502, body: null });
        const answer = snakeToCamel<unknown>(result.output.body);
        if (result.output.status >= 400) throw await refusal(path, result.output.status, answer);
        return parseResult(options.schema, result.output.status, answer);
      }
    }
    if (done) break;
  }
  throw new ApiError({ status: 502, body: { message: "The planner's answer ended before it was complete." } });
}
