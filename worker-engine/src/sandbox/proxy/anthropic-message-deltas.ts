import {
  AGENT_ACTIVITY_PHASE_THINKING,
  AGENT_ACTIVITY_PHASE_TOOL,
  type AgentActivity,
} from "@/shared/agent-activity-wire.ts";

export interface AnthropicProxyMessageDelta {
  sessionId: string;
  messageId: string;
  textDelta: string;
}

export type ObserveAnthropicProxyMessageDelta = (delta: AnthropicProxyMessageDelta) => void;

export interface AnthropicProxyActivity {
  sessionId: string;
  /** The signed turn the request belongs to; activity is never published without one. */
  turnId: string;
  activity: AgentActivity;
}

/** Who a brokered response belongs to: its signed session, and its signed turn when the token carries one. */
export interface AnthropicProxyStreamScope {
  sessionId: string;
  turnId: string | null;
}

export type ObserveAnthropicProxyActivity = (activity: AnthropicProxyActivity) => void;

interface AnthropicProxyStreamObservers {
  onMessageDelta?: ObserveAnthropicProxyMessageDelta;
  onActivity?: ObserveAnthropicProxyActivity;
}

const ANTHROPIC_SSE_CONTENT_TYPE = "text/event-stream";
const ANTHROPIC_SSE_IDENTITY_CONTENT_ENCODING = "identity";

/**
 * At most one activity update per this interval per response stream. A change
 * inside the window is held and published when it ends, so the last phase always
 * lands; repeats of the published phase are never sent at all.
 */
export const AGENT_ACTIVITY_MIN_INTERVAL_MS = 250;

/** Content blocks that mean "thinking". Anything else is not a thinking phase. */
const THINKING_BLOCK_TYPES: ReadonlySet<unknown> = new Set(["thinking", "redacted_thinking"]);
/** Content blocks that start a tool call (client tools and Anthropic server tools). */
const TOOL_BLOCK_TYPES: ReadonlySet<unknown> = new Set(["tool_use", "server_tool_use"]);
/** Anthropic's own tool-name grammar, including `mcp__server__tool` names. */
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * The activity one Anthropic stream event announces, or null when it changes
 * nothing. Only a block start or a thinking delta counts; text keeps streaming
 * through the message-delta path, and tool input is never read.
 */
export function anthropicStreamActivity(event: Record<string, unknown>): AgentActivity | null {
  if (event.type === "content_block_start") {
    const block = event.content_block;
    if (!isRecord(block)) return null;
    if (THINKING_BLOCK_TYPES.has(block.type)) return { phase: AGENT_ACTIVITY_PHASE_THINKING };
    if (TOOL_BLOCK_TYPES.has(block.type) && typeof block.name === "string" && TOOL_NAME_PATTERN.test(block.name)) {
      return { phase: AGENT_ACTIVITY_PHASE_TOOL, toolName: block.name };
    }
    return null;
  }
  if (event.type === "content_block_delta" && isRecord(event.delta) && event.delta.type === "thinking_delta") {
    return { phase: AGENT_ACTIVITY_PHASE_THINKING };
  }
  return null;
}

function sameActivity(a: AgentActivity | null, b: AgentActivity | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.phase !== b.phase) return false;
  return a.phase !== AGENT_ACTIVITY_PHASE_TOOL || a.toolName === (b as { toolName: string }).toolName;
}

export interface AgentActivityThrottleClock {
  now(): number;
  setTimer(callback: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}

const SYSTEM_CLOCK: AgentActivityThrottleClock = {
  now: () => performance.now(),
  setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface AgentActivityThrottle {
  observe(activity: AgentActivity): void;
  /** Publish a held change now and stop the timer (the stream ended). */
  flush(): void;
  /** Drop a held change and publish nothing ever again (the stream was abandoned). */
  cancel(): void;
}

/**
 * Collapses a burst of per-token stream events into phase changes: a new phase
 * is published at once unless one went out less than `minIntervalMs` ago, in
 * which case only the latest change is held and published when the window ends.
 */
export function createAgentActivityThrottle(
  publish: (activity: AgentActivity) => void,
  minIntervalMs: number = AGENT_ACTIVITY_MIN_INTERVAL_MS,
  clock: AgentActivityThrottleClock = SYSTEM_CLOCK,
): AgentActivityThrottle {
  let published: AgentActivity | null = null;
  let publishedAtMs: number | null = null;
  let held: AgentActivity | null = null;
  let timer: unknown = null;
  let cancelled = false;

  const release = (): void => {
    timer = null;
    if (cancelled) return;
    const next = held;
    held = null;
    if (next === null || sameActivity(next, published)) return;
    published = next;
    publishedAtMs = clock.now();
    publish(next);
  };

  return {
    observe(activity) {
      if (cancelled || (held === null && sameActivity(activity, published))) return;
      held = activity;
      if (timer !== null) return;
      const sinceLastMs = publishedAtMs === null ? Number.POSITIVE_INFINITY : clock.now() - publishedAtMs;
      if (sinceLastMs >= minIntervalMs) release();
      else timer = clock.setTimer(release, minIntervalMs - sinceLastMs);
    },
    flush() {
      if (timer !== null) clock.clearTimer(timer);
      release();
    },
    cancel() {
      cancelled = true;
      if (timer !== null) clock.clearTimer(timer);
      timer = null;
      held = null;
    },
  };
}

function createAnthropicMessageDeltaObserver(
  { sessionId, turnId }: AnthropicProxyStreamScope,
  observers: AnthropicProxyStreamObservers,
  abortSignal: AbortSignal | undefined,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  let bufferedText = "";
  let activeMessageId: string | null = null;
  const { onMessageDelta, onActivity } = observers;
  // Without a signed turn a late phase could not be told from the next turn's, so none is published.
  const activity =
    onActivity && turnId
      ? createAgentActivityThrottle((next) => {
          try {
            onActivity({ sessionId, turnId, activity: next });
          } catch {
            // Observation is best-effort. It must never interrupt the upstream body.
          }
        })
      : null;
  // An abandoned request publishes no phase it had held back.
  if (activity) abortSignal?.addEventListener("abort", () => activity.cancel(), { once: true });

  const observeLine = (line: string): void => {
    if (!line.startsWith("data:")) return;
    const data = line.slice("data:".length).trimStart();
    if (!data || data === "[DONE]") return;
    let event: Record<string, unknown>;
    try {
      const parsed = JSON.parse(data);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (event.type === "message_start") {
      const message = event.message;
      const messageId =
        message && typeof message === "object" && !Array.isArray(message)
          ? (message as Record<string, unknown>).id
          : null;
      activeMessageId = typeof messageId === "string" && messageId.length > 0 ? messageId : null;
      return;
    }
    if (event.type === "message_stop") {
      activeMessageId = null;
      return;
    }
    if (!activeMessageId) return;
    if (activity) {
      const next = anthropicStreamActivity(event);
      if (next) activity.observe(next);
    }
    if (event.type !== "content_block_delta" || !onMessageDelta) return;
    const delta = event.delta;
    if (!delta || typeof delta !== "object" || Array.isArray(delta)) return;
    const parsedDelta = delta as Record<string, unknown>;
    if (parsedDelta.type !== "text_delta" || typeof parsedDelta.text !== "string" || parsedDelta.text.length === 0) {
      return;
    }
    try {
      onMessageDelta({
        sessionId,
        messageId: activeMessageId,
        textDelta: parsedDelta.text,
      });
    } catch {
      // Observation is best-effort. It must never interrupt the upstream body.
    }
  };

  const observeCompleteLines = (): void => {
    let newline = bufferedText.indexOf("\n");
    while (newline >= 0) {
      const line = bufferedText.slice(0, newline).replace(/\r$/, "");
      bufferedText = bufferedText.slice(newline + 1);
      observeLine(line);
      newline = bufferedText.indexOf("\n");
    }
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      bufferedText += decoder.decode(chunk, { stream: true });
      observeCompleteLines();
    },
    flush() {
      bufferedText += decoder.decode();
      observeCompleteLines();
      if (bufferedText) observeLine(bufferedText.replace(/\r$/, ""));
      activity?.flush();
    },
  });
}

/**
 * Tee Anthropic SSE text deltas and the model's live activity to Studio while
 * leaving status, headers, and every response byte untouched for the
 * in-sandbox Claude CLI.
 */
export function wrapAnthropicResponseWithMessageDeltas(
  response: Response,
  scope: AnthropicProxyStreamScope,
  observers: AnthropicProxyStreamObservers,
  abortSignal?: AbortSignal,
): Response {
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get("content-type")?.toLowerCase().includes(ANTHROPIC_SSE_CONTENT_TYPE)
  ) {
    return response;
  }
  const [clientBody, observationBody] = response.body.tee();
  void observationBody
    .pipeThrough(createAnthropicMessageDeltaObserver(scope, observers, abortSignal))
    .pipeTo(new WritableStream(), abortSignal ? { signal: abortSignal } : undefined)
    .catch(() => {
      // Observation is best-effort and must never affect the Claude response.
    });
  const responseHeaders = new Headers(response.headers);
  // Caddy's global gzip encoder includes text/event-stream. Claude CLI 2.1.198
  // buffers that compressed broker response, so preserve SSE as identity here.
  responseHeaders.set("Content-Encoding", ANTHROPIC_SSE_IDENTITY_CONTENT_ENCODING);

  return new Response(clientBody, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
  });
}
