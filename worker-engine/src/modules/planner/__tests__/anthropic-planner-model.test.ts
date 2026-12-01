import { describe, expect, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import {
  createAnthropicPlannerModel,
  PLANNER_MAX_RETRIES,
  PLANNER_MODEL,
  PLANNER_TRANSPORT_TIMEOUT_MS,
  type PlannerMessageStream,
  type PlannerModelClient,
  type PlannerProgress,
  plannerRequest,
} from "../infra/anthropic-planner-model.ts";
import { buildPlannerPrompt, type PlannerPromptInput } from "../infra/planner-prompt.ts";
import { parsePlannerReply } from "../infra/planner-reply.ts";

/** The model client is injected in every case: no test here calls a real model. */

const PROMPT = { system: "system", user: "user turn" };

const REPLY = {
  category: "Landing Page",
  intent: "A landing page for a bakery.",
  task_type: "landing_page",
  complete: false,
  business_described: false,
  plan: ["Write the page from your goal", "  Design it, desktop and mobile  ", "", 42, "Write the page from your goal"],
  questions: [
    { topic: "goal", header: "Goal", text: "What should it do?", options: ["Sell", "Book"], recommended_option: 0 },
  ],
};

function message(text: string, stopReason: Anthropic.Message["stop_reason"] = "end_turn"): Anthropic.Message {
  return {
    id: "msg",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    stop_reason: stopReason,
    stop_sequence: null,
    content: [
      { type: "thinking", thinking: "The request names a bakery.", signature: "sig" },
      { type: "text", text, citations: null },
    ],
    usage: { input_tokens: 120, output_tokens: 40 },
  } as unknown as Anthropic.Message;
}

/** What a real stream sends around a reply: the thinking deltas, then the text block. */
const STREAM_EVENTS = [
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "The request names " } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "a bakery." } },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "", citations: null } },
] as unknown as Anthropic.MessageStreamEvent[];

function streamOf(events: readonly Anthropic.MessageStreamEvent[], final: () => Promise<Anthropic.Message>) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) yield event;
    },
    finalMessage: final,
  } satisfies PlannerMessageStream;
}

/** A client that answers every call with `answer`, and keeps what it was sent. */
function clientAnswering(
  answer: () => Promise<Anthropic.Message>,
  seen: unknown[][] = [],
  events: readonly Anthropic.MessageStreamEvent[] = STREAM_EVENTS,
): PlannerModelClient {
  return {
    messages: {
      stream: (...args: unknown[]) => {
        seen.push(args);
        return streamOf(events, answer);
      },
    } as PlannerModelClient["messages"],
  };
}

function clientThrowing(error: unknown): PlannerModelClient {
  return {
    messages: {
      stream: () =>
        streamOf([], async () => {
          throw error;
        }),
    },
  };
}

describe("the planner's model call", () => {
  test("asks Claude Haiku 5.5 for every customer, streams its thinking, and keeps structured output", async () => {
    const seen: unknown[][] = [];
    const progress: PlannerProgress[] = [];
    const model = createAnthropicPlannerModel({
      client: clientAnswering(async () => message(JSON.stringify(REPLY)), seen),
    });

    const outcome = await model.ask(PROMPT, (event) => progress.push(event));

    expect(model.model).toBe(PLANNER_MODEL);
    expect(PLANNER_MODEL).toBe("claude-haiku-5-5");
    expect(seen).toHaveLength(1);
    // The request, and no abort signal when nobody passed one: no deadline of the planner's own.
    expect(seen[0]?.[1]).toEqual({});
    const params = seen[0]?.[0] as Anthropic.MessageStreamParams;
    expect(params.model).toBe("claude-haiku-5-5");
    // The fixed system prompt is the cached prefix (#4877).
    expect(params.system).toEqual([{ type: "text", text: "system", cache_control: { type: "ephemeral" } }]);
    // No assistant prefill: the conversation ends on the user's turn.
    expect(params.messages).toEqual([{ role: "user", content: "user turn" }]);
    // Haiku 5.5 thinks adaptively; summarized, so the person can watch. No effort is forced.
    expect(params.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(params.output_config?.effort).toBeUndefined();
    expect(params.output_config?.format?.type).toBe("json_schema");
    expect(params.max_tokens).toBeGreaterThan(4_000);
    expect(progress).toEqual([
      { type: "thinking", text: "The request names " },
      { type: "thinking", text: "a bakery." },
      { type: "writing" },
    ]);
    expect(outcome).toEqual({
      ok: true,
      usage: { inputTokens: 120, outputTokens: 40 },
      reply: {
        category: "landing_page",
        intent: "A landing page for a bakery.",
        taskType: "landing_page",
        complete: false,
        businessDescribed: false,
        plan: ["Write the page from your goal", "Design it, desktop and mobile"],
        questions: [
          { topic: "goal", header: "Goal", text: "What should it do?", options: ["Sell", "Book"], recommended: 0 },
        ],
      },
    });
  });

  test("a listener that throws never stops the planning it watches", async () => {
    const model = createAnthropicPlannerModel({ client: clientAnswering(async () => message(JSON.stringify(REPLY))) });
    const outcome = await model.ask(PROMPT, () => {
      throw new Error("the stream closed");
    });
    expect(outcome.ok).toBe(true);
  });

  test("the account running out of credit is no_credit, never a throw", async () => {
    const refusal = new Anthropic.APIError(
      400,
      { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low" } },
      "Your credit balance is too low to access the Anthropic API.",
      new Headers(),
    );
    const model = createAnthropicPlannerModel({ client: clientThrowing(refusal) });
    expect(await model.ask(PROMPT)).toEqual({ ok: false, reason: "no_credit", usage: null });
  });

  test("any other provider error is provider_error, never a throw", async () => {
    for (const error of [
      new Error("401 invalid x-api-key sk-ant-secret"),
      new Anthropic.APIError(529, undefined, "Overloaded", new Headers()),
      new Anthropic.APIConnectionError({ message: "socket hang up" }),
    ]) {
      const model = createAnthropicPlannerModel({ client: clientThrowing(error) });
      expect(await model.ask(PROMPT)).toEqual({ ok: false, reason: "provider_error", usage: null });
    }
  });

  test("caches one fixed system prefix: two different requests send the same system bytes and schema", () => {
    const input = (words: string, roundNumber: number): PlannerPromptInput => ({
      catalog: {
        topics: [],
        taskTypes: [{ id: "landing_page", label: "Landing page", hints: ["goal"] }],
        remix: { id: "remix", label: "Remix", hints: [] },
        remixOnlyTopics: [],
        noWebsiteTopics: [],
      },
      words,
      roundNumber,
      taskType: null,
      hintTopics: [],
      remix: false,
      templateTitle: null,
      answers: roundNumber > 1 ? [{ header: "Goal", answer: "Weekly subscriptions" }] : [],
      brandBlock: null,
      noWebsite: roundNumber > 1,
    });
    const first = plannerRequest(buildPlannerPrompt(input("A landing page for my bakery", 1)));
    const second = plannerRequest(buildPlannerPrompt(input("An app for booking dog walkers", 2)));
    expect(first.system).toEqual([{ type: "text", text: expect.any(String), cache_control: { type: "ephemeral" } }]);
    expect(JSON.stringify(second.system)).toBe(JSON.stringify(first.system));
    expect(JSON.stringify(second.output_config)).toBe(JSON.stringify(first.output_config));
    expect(first.messages).not.toEqual(second.messages);
  });

  test("reports the prompt-cache counts when the response has them", async () => {
    const cached = message(JSON.stringify(REPLY));
    cached.usage = { ...cached.usage, cache_creation_input_tokens: 0, cache_read_input_tokens: 2_200 };
    const outcome = await createAnthropicPlannerModel({ client: clientAnswering(async () => cached) }).ask(PROMPT);
    expect(outcome.usage).toEqual({
      inputTokens: 120,
      outputTokens: 40,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 2_200,
    });
  });

  test("a call that fails mid-stream still reports the tokens the stream had counted", async () => {
    const partial = message("{", "end_turn");
    partial.usage = { ...partial.usage, input_tokens: 900, output_tokens: 310 };
    const client: PlannerModelClient = {
      messages: {
        stream: () => ({
          async *[Symbol.asyncIterator]() {
            yield STREAM_EVENTS[0] as Anthropic.MessageStreamEvent;
            throw new Anthropic.APIConnectionError({ message: "socket hang up" });
          },
          finalMessage: async () => partial,
          currentMessage: partial,
        }),
      } as PlannerModelClient["messages"],
    };
    const outcome = await createAnthropicPlannerModel({ client }).ask(PROMPT);
    expect(outcome).toEqual({ ok: false, reason: "provider_error", usage: { inputTokens: 900, outputTokens: 310 } });
  });

  test("a call the person left is stopped: the signal reaches the SDK, and it ends cancelled with its tokens", async () => {
    const partial = message("{", "end_turn");
    partial.usage = { ...partial.usage, input_tokens: 700, output_tokens: 90 };
    const abort = new AbortController();
    let passed: AbortSignal | undefined;
    const client: PlannerModelClient = {
      messages: {
        stream: (_params: unknown, options?: { signal?: AbortSignal }) => {
          passed = options?.signal;
          return {
            async *[Symbol.asyncIterator]() {
              yield STREAM_EVENTS[1] as Anthropic.MessageStreamEvent;
              abort.abort();
              throw new Anthropic.APIUserAbortError();
            },
            finalMessage: async () => partial,
            currentMessage: partial,
          };
        },
      } as PlannerModelClient["messages"],
    };
    const outcome = await createAnthropicPlannerModel({ client }).ask(PROMPT, undefined, abort.signal);
    expect(passed).toBe(abort.signal);
    expect(outcome).toEqual({ ok: false, reason: "cancelled", usage: { inputTokens: 700, outputTokens: 90 } });
    // Already left: no call at all.
    let called = false;
    const idle: PlannerModelClient = {
      messages: {
        stream: () => {
          called = true;
          return streamOf([], async () => partial);
        },
      } as PlannerModelClient["messages"],
    };
    expect(await createAnthropicPlannerModel({ client: idle }).ask(PROMPT, undefined, abort.signal)).toEqual({
      ok: false,
      reason: "cancelled",
      usage: null,
    });
    expect(called).toBe(false);
  });

  test("one attempt per call, and the SDK's 10-minute timeout kept as a named transport bound", () => {
    expect(PLANNER_MAX_RETRIES).toBe(0);
    expect(PLANNER_TRANSPORT_TIMEOUT_MS).toBe(600_000);
  });

  test("a reply cut short or refused is unusable", async () => {
    for (const stop of ["max_tokens", "refusal"] as const) {
      const model = createAnthropicPlannerModel({ client: clientAnswering(async () => message("{", stop)) });
      expect(await model.ask(PROMPT)).toEqual({
        ok: false,
        reason: "unusable_reply",
        usage: { inputTokens: 120, outputTokens: 40 },
      });
    }
  });

  test("a reply that is not the planner's JSON is unusable", async () => {
    const model = createAnthropicPlannerModel({ client: clientAnswering(async () => message("Sure! Here you go.")) });
    expect(await model.ask(PROMPT)).toMatchObject({ ok: false, reason: "unusable_reply" });
  });

  test("prose around the JSON is unusable too: structured output answers JSON only", async () => {
    const model = createAnthropicPlannerModel({
      client: clientAnswering(async () => message(`Here is the plan: ${JSON.stringify(REPLY)}`)),
    });
    expect(await model.ask(PROMPT)).toMatchObject({ ok: false, reason: "unusable_reply" });
  });
});

describe("the reply parse", () => {
  test("refuses a reply whose shape is wrong", () => {
    expect(parsePlannerReply("nope").ok).toBe(false);
    expect(parsePlannerReply("[]").ok).toBe(false);
    expect(parsePlannerReply(JSON.stringify({ ...REPLY, complete: "yes" })).ok).toBe(false);
    expect(parsePlannerReply(JSON.stringify({ ...REPLY, questions: null })).ok).toBe(false);
    expect(parsePlannerReply(JSON.stringify({ ...REPLY, intent: "  " })).ok).toBe(false);
  });

  test("drops one bad question and keeps the others", () => {
    const parsed = parsePlannerReply(
      JSON.stringify({
        ...REPLY,
        questions: [
          { topic: "goal", header: "Goal", text: "", options: ["a", "b"], recommended_option: 0 },
          { topic: "Tone of voice", header: "Tone", text: "How should it sound?", options: ["a", "b"] },
        ],
      }),
    );
    expect(parsed.ok && parsed.reply.questions.map((question) => [question.topic, question.recommended])).toEqual([
      ["tone_of_voice", 0],
    ]);
  });

  test("fits a long header to the card and bounds the intent", () => {
    const parsed = parsePlannerReply(
      JSON.stringify({
        ...REPLY,
        intent: "x".repeat(900),
        questions: [{ ...REPLY.questions[0], header: "A header that is far too long for a phone card" }],
      }),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.reply.intent.length).toBe(600);
    expect(Array.from(parsed.reply.questions[0]?.header ?? "").length).toBeLessThanOrEqual(24);
  });

  test("a null task type is no design task type", () => {
    const parsed = parsePlannerReply(JSON.stringify({ ...REPLY, task_type: null }));
    expect(parsed.ok && parsed.reply.taskType).toBeNull();
  });
});
