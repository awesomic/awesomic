import { describe, expect, test } from "bun:test";
import type { AnthropicLike } from "@/agent/title-generator.ts";
import { generateNextSteps, normalizeNextSteps } from "@/agent/turn-next-steps.ts";
import {
  maybeRecordNextSteps,
  nextStepsEnabled,
  recordTurnResultAndNextSteps,
} from "@/agent/turn-next-steps-updater.ts";
import { readTurnResult, TURN_RESULT_EVENT_TYPE, turnResultToWire } from "@/agent/turn-result.ts";
import type { NextStep, TurnResult } from "@/shared/types/turn-result.ts";

const result: TurnResult = {
  v: 1,
  kind: "website",
  main: { path: "index.html" },
  files: ["index.html"],
  extraFiles: 0,
};

const proposal = {
  next: [
    { text: "Add pricing", kind: "keep_going" },
    { text: "Add my logo", kind: "keep_going" },
    { text: "Brighter style", kind: "new_direction" },
  ],
};

describe("normalizeNextSteps", () => {
  test("keeps a good proposal as is, keep_going first and the new direction last", () => {
    const shuffled = { next: [proposal.next[2], proposal.next[0], proposal.next[1]] };
    expect(normalizeNextSteps(shuffled, [])).toEqual(proposal.next as never);
  });

  test("drops chips over three words or over the character limit, and empty ones", () => {
    const steps = normalizeNextSteps(
      {
        next: [
          { text: "Add a full pricing section with plans", kind: "keep_going" },
          { text: "Add FAQs.", kind: "keep_going" },
          { text: "   ", kind: "keep_going" },
          { text: "Antidisestablishmentarianism hyperextended", kind: "keep_going" },
        ],
      },
      [],
    );
    expect(steps).toEqual([{ text: "Add FAQs", kind: "keep_going" }]);
  });

  test("never repeats a chip the chat already showed, or a repeat within the list, ignoring case", () => {
    const steps = normalizeNextSteps(
      {
        next: [
          { text: "add pricing", kind: "keep_going" },
          { text: "Add booking page", kind: "keep_going" },
          { text: "Add Booking Page", kind: "keep_going" },
          { text: "Dark mode", kind: "new_direction" },
        ],
      },
      ["Add pricing"],
    );
    expect(steps.map((s) => s.text)).toEqual(["Add booking page", "Dark mode"]);
  });

  test("at most two keep_going, one new_direction and three in all; unknown kinds and junk are ignored", () => {
    const steps = normalizeNextSteps(
      {
        next: [
          { text: "One", kind: "keep_going" },
          { text: "Two", kind: "keep_going" },
          { text: "Three", kind: "keep_going" },
          { text: "Four", kind: "new_direction" },
          { text: "Five", kind: "new_direction" },
          { text: "Six", kind: "surprise" },
          null,
          "string",
        ],
      },
      [],
    );
    expect(steps.map((s) => s.text)).toEqual(["One", "Two", "Four"]);
    expect(normalizeNextSteps(null, [])).toEqual([]);
    expect(normalizeNextSteps({ next: "no" }, [])).toEqual([]);
  });
});

function fakeClient(text: string, stopReason = "end_turn") {
  const calls: unknown[] = [];
  const client = {
    messages: {
      create: async (args: unknown) => {
        calls.push(args);
        return { content: [{ type: "text", text }], stop_reason: stopReason };
      },
    },
  } as unknown as AnthropicLike;
  return { client, calls };
}

describe("generateNextSteps", () => {
  const input = {
    result,
    request: "Make a site for my dental clinic",
    reply: "The site is ready.",
    alreadyShown: ["Add FAQs"],
  };

  test("parses the model's JSON, even inside a fenced block, and passes the history to avoid", async () => {
    const { client, calls } = fakeClient(`\`\`\`json\n${JSON.stringify(proposal)}\n\`\`\``);
    const steps = await generateNextSteps(input, { client });
    expect(steps).toHaveLength(3);
    const sent = JSON.stringify(calls[0]);
    expect(sent).toContain("Already shown: Add FAQs");
    expect(sent).toContain("main file: index.html");
    expect(sent).toContain("dental clinic");
  });

  test("a cut-off or unreadable answer means no buttons", async () => {
    expect(
      await generateNextSteps(input, { client: fakeClient(JSON.stringify(proposal), "max_tokens").client }),
    ).toEqual([]);
    expect(await generateNextSteps(input, { client: fakeClient("sorry, no").client })).toEqual([]);
  });
});

describe("maybeRecordNextSteps", () => {
  function pool(options: { turn?: unknown[]; update?: unknown[] } = {}) {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    return {
      calls,
      pool: {
        query: async (sql: string, params?: unknown[]) => {
          calls.push({ sql, params });
          if (sql.includes("AS request")) {
            return { rows: options.turn ?? [{ request: "Make a site", reply: "Ready." }] };
          }
          if (sql.includes("AS shown")) return { rows: [{ shown: [{ text: "Add FAQs", kind: "keep_going" }] }] };
          if (sql.includes("jsonb_set")) {
            return {
              rows: options.update ?? [{ content: { text: "Ready.", result: { ...result, next: proposal.next } } }],
            };
          }
          return { rows: [] };
        },
      },
    };
  }
  const run = (p: ReturnType<typeof pool>, published: unknown[], text = JSON.stringify(proposal)) =>
    maybeRecordNextSteps(
      {
        pool: p.pool,
        bus: { publishSide: (_s: string, e: unknown) => void published.push(e) },
        client: fakeClient(text).client,
      } as never,
      { sessionId: "s1", messageId: "m1", result },
    );

  test("stores the buttons only if the card has none yet, then sends the whole result to the open chat", async () => {
    const p = pool();
    const published: unknown[] = [];
    const steps = await run(p, published);
    expect(steps?.map((s) => s.text)).toEqual(["Add pricing", "Add my logo", "Brighter style"]);
    const write = p.calls.find((c) => c.sql.includes("jsonb_set"));
    expect(write?.sql).toContain("NOT (content->'result' ? 'next')");
    expect(published).toEqual([
      {
        type: TURN_RESULT_EVENT_TYPE,
        payload: { message_id: "m1", result: turnResultToWire({ ...result, next: proposal.next as NextStep[] }) },
      },
    ]);
  });

  test("a lost race, an empty proposal and a missing turn publish nothing", async () => {
    const published: unknown[] = [];
    expect(await run(pool({ update: [] }), published)).toBeNull();
    expect(await run(pool(), published, "no json here")).toBeNull();
    expect(await run(pool({ turn: [] }), published)).toBeNull();
    expect(published).toEqual([]);
  });

  test("a result the chat draws no card for makes no model call and reads nothing", async () => {
    for (const kind of ["video", "document", "file"] as const) {
      const p = pool();
      const fake = fakeClient(JSON.stringify(proposal));
      const published: unknown[] = [];
      const steps = await maybeRecordNextSteps(
        {
          pool: p.pool,
          bus: { publishSide: (_s: string, e: unknown) => void published.push(e) },
          client: fake.client,
        } as never,
        { sessionId: "s1", messageId: "m1", result: { ...result, kind, main: { path: "out/file" } } },
      );
      expect(steps).toBeNull();
      expect(fake.calls).toHaveLength(0);
      expect(p.calls).toHaveLength(0);
      expect(published).toEqual([]);
    }
    for (const kind of ["website", "slides", "image", "images"] as const) {
      const fake = fakeClient(JSON.stringify(proposal));
      await maybeRecordNextSteps(
        { pool: pool().pool, bus: { publishSide: () => undefined }, client: fake.client } as never,
        {
          sessionId: "s1",
          messageId: "m1",
          result: { ...result, kind },
        },
      );
      expect(fake.calls).toHaveLength(1);
    }
  });

  test("RESULT_NEXT_STEPS_ENABLED=false stops the paid model call and touches nothing", async () => {
    expect(nextStepsEnabled({})).toBe(true);
    expect(nextStepsEnabled({ RESULT_NEXT_STEPS_ENABLED: "true" })).toBe(true);
    expect(nextStepsEnabled({ RESULT_NEXT_STEPS_ENABLED: "false" })).toBe(false);
    const saved = process.env.RESULT_NEXT_STEPS_ENABLED;
    process.env.RESULT_NEXT_STEPS_ENABLED = "false";
    try {
      const p = pool();
      const fake = fakeClient(JSON.stringify(proposal));
      const published: unknown[] = [];
      const steps = await maybeRecordNextSteps(
        {
          pool: p.pool,
          bus: { publishSide: (_s: string, e: unknown) => void published.push(e) },
          client: fake.client,
        } as never,
        { sessionId: "s1", messageId: "m1", result },
      );
      expect(steps).toBeNull();
      expect(fake.calls).toHaveLength(0);
      expect(p.calls).toHaveLength(0);
      expect(published).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.RESULT_NEXT_STEPS_ENABLED;
      else process.env.RESULT_NEXT_STEPS_ENABLED = saved;
    }
  });

  test("without a model key it does nothing, and a database failure is swallowed", async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "";
    try {
      const p = pool();
      expect(
        await maybeRecordNextSteps({ pool: p.pool, bus: { publishSide: () => undefined } } as never, {
          sessionId: "s",
          messageId: "m",
          result,
        }),
      ).toBeNull();
      expect(p.calls).toHaveLength(0);
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = saved;
    }
    const broken = { query: async () => Promise.reject(new Error("db down")) };
    expect(
      await maybeRecordNextSteps(
        { pool: broken, bus: { publishSide: () => undefined }, client: fakeClient("{}").client } as never,
        { sessionId: "s", messageId: "m", result },
      ),
    ).toBeNull();
  });
});

describe("a stored result keeps its buttons only when they are valid", () => {
  test("valid chips survive reading; a bad one drops the chips but keeps the card", () => {
    const withNext = { result: { ...result, next: proposal.next } };
    expect(readTurnResult(withNext)?.next).toEqual(proposal.next as never);
    const bad = readTurnResult({
      result: {
        ...result,
        next: [
          { text: "Add a whole new pricing section", kind: "keep_going" },
          { text: "x", kind: "nope" },
        ],
      },
    });
    expect(bad?.kind).toBe("website");
    expect(bad && "next" in bad).toBe(false);
    expect(
      readTurnResult({ result: { ...result, next: [] } }) &&
        "next" in (readTurnResult({ result: { ...result, next: [] } }) as object),
    ).toBe(false);
  });
});

describe("recordTurnResultAndNextSteps", () => {
  const written = { content: { path: "index.html", size: 5, mimeType: "text/html", deletedAt: null } };
  function chainPool() {
    const calls: string[] = [];
    return {
      calls,
      pool: {
        query: async (sql: string) => {
          calls.push(sql);
          if (sql.includes("AS request")) return { rows: [{ request: "Make a site", reply: "Ready." }] };
          if (sql.includes("AS shown")) return { rows: [{ shown: [] }] };
          if (sql.includes("jsonb_set")) return { rows: [{ content: { result: { ...result, next: proposal.next } } }] };
          if (sql.includes("agent_turn_settlements")) {
            return {
              rows: [
                {
                  turn_seq: "1",
                  reply_id: "m1",
                  reply_content: { type: "message", role: "assistant", text: "Ready." },
                  reply_role: "assistant",
                  reply_type: "message",
                  reply_subagent_id: null,
                },
              ],
            };
          }
          if (sql.includes("'file_write'")) return { rows: [written] };
          if (sql.includes("RETURNING id")) return { rows: [{ id: "m1" }] };
          return { rows: [] };
        },
      },
    };
  }

  test("stores the card first and the buttons second, each sent to the open chat", async () => {
    const p = chainPool();
    const published: Array<{ payload: { result: { next?: unknown } } }> = [];
    await recordTurnResultAndNextSteps(
      {
        pool: p.pool,
        bus: { publishSide: (_s: string, e: unknown) => void published.push(e as never) },
        client: fakeClient(JSON.stringify(proposal)).client,
      } as never,
      { sessionId: "s1", terminalStatus: "idle", turnMessageId: "t1" },
    );
    expect(published).toHaveLength(2);
    expect(published[0]?.payload.result.next).toBeUndefined();
    expect(published[1]?.payload.result.next).toHaveLength(3);
    const storedAt = p.calls.findIndex((sql) => sql.includes("RETURNING id"));
    const stepsAt = p.calls.findIndex((sql) => sql.includes("jsonb_set"));
    expect(storedAt).toBeGreaterThan(-1);
    expect(stepsAt).toBeGreaterThan(storedAt);
  });

  test("a turn that made nothing, or ended unfinished, runs no second step and never throws", async () => {
    const unfinished = chainPool();
    await recordTurnResultAndNextSteps(
      { pool: unfinished.pool, bus: { publishSide: () => undefined }, client: fakeClient("{}").client } as never,
      { sessionId: "s1", terminalStatus: "awaiting_user" },
    );
    expect(unfinished.calls).toEqual([]);
    const failing = {
      query: async () => {
        throw new Error("db down");
      },
    };
    await recordTurnResultAndNextSteps(
      { pool: failing, bus: { publishSide: () => undefined }, client: fakeClient("{}").client } as never,
      { sessionId: "s1", terminalStatus: "idle" },
    );
  });
});
