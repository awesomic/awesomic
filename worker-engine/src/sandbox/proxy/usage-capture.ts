// worker-engine/src/sandbox/proxy/usage-capture.ts
//
// Broker-side observation of LLM usage flowing through the key-swap proxies.
// This is the tamper-proof billing FLOOR for DigitalOcean runtime turns: the
// droplet's self-reported turn usage can be forged or lost (leaked rt_ token,
// crashed turn) — what the broker itself saw cannot. Rows land in
// runtime_llm_usage (migration 145) and are settled by the reconciliation
// sweep. Observation is best-effort by design: a parse miss weakens the abuse
// floor but never touches billing for honest turns (turn-side rows stay the
// authoritative charge) and NEVER breaks the passthrough response.

export type ProxyLlmProvider = "openai" | "anthropic" | "openrouter";

export interface ObservedLlmUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  /** Provider-reported USD (OpenRouter `usage.cost`); preferred over local estimates. */
  providerCostUsd: number | undefined;
}

// Non-stream JSON scan bounds. Imagegen responses through /proxy/openrouter are
// multi-MB base64 JSON whose top-level `usage` serializes AFTER `choices` — the
// model is in the head, the usage object is in the tail, so a bounded head +
// rolling tail captures both without ever buffering the full body.
export const USAGE_SCAN_HEAD_BYTES = 256 * 1024;
export const USAGE_SCAN_TAIL_BYTES = 64 * 1024;
/** SSE lines longer than this are dropped unparsed (usage events are tiny). */
export const USAGE_SCAN_MAX_SSE_LINE_BYTES = 1024 * 1024;

interface WireUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  input_tokens_details?: { cached_tokens?: number };
  cost?: number;
}

interface ScanState {
  model: string | null;
  usage: WireUsage | null;
}

export interface UsageScanner {
  observe(chunk: Uint8Array): void;
  finalize(): ObservedLlmUsage | null;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * Fold one parsed wire payload into the scan state. Handles every shape the
 * three brokered upstreams emit: top-level `usage` (chat completions, Anthropic
 * message + message_delta), `message.usage` (Anthropic message_start), and
 * `response.usage` (OpenAI Responses `response.completed`). Later values win —
 * Anthropic's final message_delta carries the authoritative output count.
 */
function foldPayload(state: ScanState, payload: Record<string, unknown>): void {
  const message = asRecord(payload.message);
  const response = asRecord(payload.response);
  const model = payload.model ?? message?.model ?? response?.model;
  if (typeof model === "string" && model) state.model = model;
  const usage = asRecord(payload.usage) ?? asRecord(message?.usage) ?? asRecord(response?.usage);
  if (!usage) return;
  const merged: WireUsage = { ...(state.usage ?? {}) };
  for (const [key, value] of Object.entries(usage)) {
    if (value !== undefined && value !== null) (merged as Record<string, unknown>)[key] = value;
  }
  state.usage = merged;
}

/** Map the merged wire usage onto the pricing-table's token categories. */
function normalize(provider: ProxyLlmProvider, state: ScanState): ObservedLlmUsage | null {
  const usage = state.usage;
  if (!usage) return null;
  let inputTokens: number;
  let outputTokens: number;
  let cacheCreation = 0;
  let cacheRead = 0;
  const prompt = num(usage.prompt_tokens);
  const input = num(usage.input_tokens);
  if (prompt !== undefined) {
    // OpenAI/OpenRouter chat: prompt_tokens INCLUDES cached tokens.
    cacheRead = num(usage.prompt_tokens_details?.cached_tokens) ?? 0;
    inputTokens = Math.max(0, prompt - cacheRead);
    outputTokens = num(usage.completion_tokens) ?? 0;
  } else if (input !== undefined || num(usage.output_tokens) !== undefined) {
    const responsesCached = num(usage.input_tokens_details?.cached_tokens);
    if (responsesCached !== undefined) {
      // OpenAI Responses: input_tokens INCLUDES cached tokens.
      cacheRead = responsesCached;
      inputTokens = Math.max(0, (input ?? 0) - cacheRead);
    } else {
      // Anthropic: input_tokens EXCLUDES cache reads/writes — direct mapping.
      cacheCreation = num(usage.cache_creation_input_tokens) ?? 0;
      cacheRead = num(usage.cache_read_input_tokens) ?? 0;
      inputTokens = input ?? 0;
    }
    outputTokens = num(usage.output_tokens) ?? 0;
  } else {
    return null;
  }
  return {
    model: state.model ?? "unknown",
    inputTokens,
    outputTokens,
    cacheCreationInputTokens: cacheCreation,
    cacheReadInputTokens: cacheRead,
    // `cost` is OpenRouter's credits-in-USD field; other upstreams never set it.
    providerCostUsd: provider === "openrouter" ? num(usage.cost) : undefined,
  };
}

function tryFold(state: ScanState, jsonText: string): void {
  try {
    const payload = asRecord(JSON.parse(jsonText));
    if (payload) foldPayload(state, payload);
  } catch {
    // Malformed or truncated payload — observation is best-effort.
  }
}

/** Incremental SSE scanner: parses only usage-bearing `data:` lines, bounded per line. */
function createSseScanner(provider: ProxyLlmProvider): UsageScanner {
  const state: ScanState = { model: null, usage: null };
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let pending = "";
  const handleLine = (line: string) => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    // Cheap pre-filter: only usage-bearing events are worth a JSON.parse.
    if (!payload.includes('"usage"')) return;
    tryFold(state, payload);
  };
  return {
    observe(chunk: Uint8Array): void {
      pending += decoder.decode(chunk, { stream: true });
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        handleLine(pending.slice(0, newline).trimEnd());
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
      // A pathological line without newlines must not buffer unboundedly.
      if (pending.length > USAGE_SCAN_MAX_SSE_LINE_BYTES) pending = "";
    },
    finalize(): ObservedLlmUsage | null {
      handleLine(pending.trimEnd());
      return normalize(provider, state);
    },
  };
}

/**
 * Non-stream JSON scanner: bounded head + rolling tail. Small bodies parse
 * whole from the head; oversize bodies (imagegen base64) extract the model
 * from the head and the trailing `usage` object from the tail.
 */
function createJsonScanner(provider: ProxyLlmProvider): UsageScanner {
  const state: ScanState = { model: null, usage: null };
  let head = "";
  let tail = "";
  let total = 0;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  return {
    observe(chunk: Uint8Array): void {
      total += chunk.byteLength;
      const text = decoder.decode(chunk, { stream: true });
      if (head.length < USAGE_SCAN_HEAD_BYTES) {
        head += text.slice(0, USAGE_SCAN_HEAD_BYTES - head.length);
      }
      tail = (tail + text).slice(-USAGE_SCAN_TAIL_BYTES);
    },
    finalize(): ObservedLlmUsage | null {
      if (total <= USAGE_SCAN_HEAD_BYTES) {
        tryFold(state, head);
        return normalize(provider, state);
      }
      const model = /"model"\s*:\s*"([^"\\]+)"/.exec(head)?.[1];
      if (model) state.model = model;
      const usageJson = extractTrailingUsageObject(tail);
      if (usageJson) tryFold(state, `{"usage":${usageJson}}`);
      return normalize(provider, state);
    },
  };
}

/** Slice the LAST balanced `"usage": {...}` object out of the tail buffer. */
function extractTrailingUsageObject(tail: string): string | null {
  const keyAt = tail.lastIndexOf('"usage"');
  if (keyAt === -1) return null;
  const braceAt = tail.indexOf("{", keyAt);
  if (braceAt === -1) return null;
  let depth = 0;
  for (let i = braceAt; i < tail.length; i++) {
    const ch = tail[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return tail.slice(braceAt, i + 1);
    }
  }
  return null;
}

export function createUsageScanner(provider: ProxyLlmProvider, contentType: string | null): UsageScanner {
  return contentType?.includes("text/event-stream") ? createSseScanner(provider) : createJsonScanner(provider);
}

/**
 * Wrap a proxied upstream response so its bytes stream through unchanged while
 * a side scanner extracts usage; `onUsage` fires once at stream end when usage
 * was present. Non-2xx and bodyless responses pass through untouched. Scanner
 * or callback failures are swallowed — observation must never break inference.
 */
export function wrapResponseWithUsageCapture(
  response: Response,
  provider: ProxyLlmProvider,
  onUsage: (usage: ObservedLlmUsage) => void,
): Response {
  if (!response.ok || response.body === null) return response;
  const scanner = createUsageScanner(provider, response.headers.get("content-type"));
  const capture = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      try {
        scanner.observe(chunk);
      } catch {
        // Best-effort observation only.
      }
    },
    flush() {
      try {
        const usage = scanner.finalize();
        if (usage) onUsage(usage);
      } catch {
        // Recorder failures must never surface into the passthrough stream.
      }
    },
  });
  return new Response(response.body.pipeThrough(capture), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Spend-settlement variant of usage capture. The fire-on-flush capture above
 * only settles on a CLEAN stream end: a client disconnect (readable cancelled)
 * or an upstream error (writable aborted) mid-stream skips `flush()` entirely,
 * and Bun fires no transformer `cancel`. For the runtime billing floor that's a
 * best-effort miss, but for the sbx_ spend reservation it means the reservation
 * is never settled and the reaper later releases it as ZERO — the input tokens
 * anthropic already billed escape the cap.
 *
 * So drive an INDEPENDENT observation drain off a teed branch whose terminal
 * state is observable: a clean end resolves → `onSettled`; a disconnect/error →
 * `onAborted`, with whatever usage the broker saw (anthropic streams input tokens
 * in `message_start` before any output, so a mid-stream abort usually still has
 * the input count). A clean end that parsed no usage also routes to `onAborted`
 * (with null) so a real accepted turn is never billed as zero. The client branch
 * streams byte-for-byte unchanged; `signal` tears the observation drain down in
 * lockstep with a client disconnect so we never keep draining upstream after the
 * caller is gone.
 */
export function wrapResponseWithSettledUsageCapture(
  response: Response,
  provider: ProxyLlmProvider,
  handlers: {
    onSettled: (usage: ObservedLlmUsage) => void;
    onAborted: (usage: ObservedLlmUsage | null) => void;
  },
  signal?: AbortSignal,
): Response {
  if (!response.ok || response.body === null) return response;
  const scanner = createUsageScanner(provider, response.headers.get("content-type"));
  const [clientBody, observationBody] = response.body.tee();
  let settled = false;
  const finalize = (aborted: boolean) => {
    if (settled) return;
    settled = true;
    let usage: ObservedLlmUsage | null = null;
    try {
      usage = scanner.finalize();
    } catch {
      usage = null;
    }
    try {
      if (!aborted && usage) handlers.onSettled(usage);
      else handlers.onAborted(usage);
    } catch {
      // Settlement must never surface into the passthrough stream.
    }
  };
  // Bun does not reject an IDLE `pipeTo` when its signal aborts (only an in-flight
  // write), so settle explicitly on the abort event too. The signal still goes to
  // pipeTo so an actively-streaming drain is also torn down on a client disconnect.
  if (signal) {
    if (signal.aborted) queueMicrotask(() => finalize(true));
    else signal.addEventListener("abort", () => finalize(true), { once: true });
  }
  void observationBody
    .pipeTo(
      new WritableStream<Uint8Array>({
        write(chunk) {
          try {
            scanner.observe(chunk);
          } catch {
            // Best-effort observation only.
          }
        },
      }),
      signal ? { signal } : undefined,
    )
    .then(() => finalize(false))
    .catch(() => finalize(true));
  return new Response(clientBody, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
