/**
 * The planner's progress on the wire (#4715).
 *
 * The planner has no product deadline: once a task enters it, it runs until
 * the model answers, bounded only by the model client's 10-minute transport
 * timeout (`PLANNER_TRANSPORT_TIMEOUT_MS`), which ends as `provider_error`
 * (one attempt, no SDK retries). So a planning request (`brief/start`, `brief/answer`,
 * `brief/retry`) can answer as an event stream: the client that sends
 * `Accept: text/event-stream` gets the planner's progress while it runs —
 * the model's summarized thinking as it arrives, then "writing" — and the
 * request's own answer last, as the `result` event. Without that header the
 * route answers plain JSON, as before.
 *
 *   event: progress   data: {"type":"thinking","text":"…"} | {"type":"writing"}
 *   event: result     data: {"status":201,"body":{…the JSON the route would answer…}}
 *
 * The stream is a `text/event-stream` response, so the server takes it off
 * the idle clock (`keepEventStreamOpen`) and keepalives hold the proxies open.
 * A client that leaves stops the planner: the request's signal aborts, the
 * model call stops (its tokens are still recorded), nothing is written to the
 * plan, and the keepalive stops with it. The plan stays as it was, so the
 * person who comes back answers or retries again.
 */

import { errorToResponse } from "@/api/middleware/error-handler.ts";
import type { PlannerProgress, PlannerProgressListener } from "@/modules/planner/index.ts";
import { WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("brief-planner");

export const BRIEF_PLANNER_PROGRESS_EVENT = "progress";
export const BRIEF_PLANNER_RESULT_EVENT = "result";
const KEEPALIVE_MS = 10_000;

/** Whether the client asked to watch the planner work. */
export function wantsPlannerProgress(req: Request): boolean {
  return (req.headers.get("accept") ?? "").toLowerCase().includes("text/event-stream");
}

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** What a planning request hands the planner: the progress listener, and the signal that stops it. */
export interface PlannerRun {
  onProgress: PlannerProgressListener | undefined;
  signal: AbortSignal;
}

async function resultOf(work: () => Promise<Response>): Promise<{ status: number; body: unknown }> {
  let response: Response;
  try {
    response = await work();
  } catch (error) {
    if (!(error instanceof WorkerError)) {
      log.error("brief planner request failed", { error_kind: error instanceof Error ? error.name : typeof error });
    }
    response = errorToResponse(error);
  }
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null };
}

/**
 * Runs a planning request, as JSON or as an event stream. `work` receives the
 * listener and the signal to hand the planner, and answers the response the
 * route would send. The signal aborts when the client leaves: the request's own
 * signal for JSON, and the stream's cancellation as well for an event stream.
 */
export function plannerResponse(
  req: Request,
  work: (run: PlannerRun) => Promise<Response>,
): Promise<Response> | Response {
  if (!wantsPlannerProgress(req)) return work({ onProgress: undefined, signal: req.signal });
  const encoder = new TextEncoder();
  const abort = new AbortController();
  const leave = () => abort.abort();
  req.signal.addEventListener("abort", leave, { once: true });
  let open = true;
  let keepalive: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    open = false;
    clearInterval(keepalive);
    req.signal.removeEventListener("abort", leave);
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (chunk: string) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          open = false;
        }
      };
      keepalive = setInterval(() => send(":keepalive\n\n"), KEEPALIVE_MS);
      send("retry: 3000\n\n");
      const onProgress = (event: PlannerProgress) => send(frame(BRIEF_PLANNER_PROGRESS_EVENT, event));
      void resultOf(() => work({ onProgress, signal: abort.signal }))
        .then((result) => {
          send(frame(BRIEF_PLANNER_RESULT_EVENT, result));
          if (open) controller.close();
        })
        .catch((error: unknown) => {
          log.error("brief planner stream failed", { error_kind: error instanceof Error ? error.name : typeof error });
          if (open) controller.close();
        })
        .finally(stop);
    },
    // The client left: stop the keepalive and the planner's call.
    cancel() {
      stop();
      abort.abort();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      // Identity, so Caddy's gzip never holds a thinking delta back (see agent-events-sse.ts).
      "Content-Encoding": "identity",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
