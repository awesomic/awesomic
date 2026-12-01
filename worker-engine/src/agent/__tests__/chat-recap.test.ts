import { describe, expect, test } from "bun:test";
import {
  buildRecapTurnNote,
  cleanRecap,
  formatRecapForTranscript,
  MAX_RECAP_CHARS,
  MESSAGE_RECAP_EVENT_TYPE,
  RECAP_MIN_REPLIES,
  RECAP_MIN_REPLY_CHARS,
  readRecap,
  shouldGenerateRecap,
} from "@/agent/chat-recap.ts";
import {
  finalAgentReplies,
  loadLatestReplyRecap,
  maybeRecordChatRecap,
  recapProgress,
} from "@/agent/chat-recap-updater.ts";
import { serializeTaskConversationRow } from "@/agent/task-conversation-display.ts";
import type { AnthropicLike } from "@/agent/title-generator.ts";

const RECAP = "Done: the cafe page top. Next: pick a menu style.";

describe("shouldGenerateRecap", () => {
  const long = RECAP_MIN_REPLY_CHARS;

  test("fires only once enough replies and enough reply text piled up", () => {
    expect(shouldGenerateRecap({ repliesSinceRecap: RECAP_MIN_REPLIES, charsSinceRecap: long })).toBe(true);
    expect(shouldGenerateRecap({ repliesSinceRecap: 9, charsSinceRecap: long * 3 })).toBe(true);
  });

  test("stays quiet in a short or quick chat", () => {
    expect(shouldGenerateRecap({ repliesSinceRecap: RECAP_MIN_REPLIES - 1, charsSinceRecap: long * 5 })).toBe(false);
    expect(shouldGenerateRecap({ repliesSinceRecap: 12, charsSinceRecap: long - 1 })).toBe(false);
  });

  test("rejects non-integer counts", () => {
    expect(shouldGenerateRecap({ repliesSinceRecap: Number.NaN, charsSinceRecap: long })).toBe(false);
    expect(shouldGenerateRecap({ repliesSinceRecap: 4.5, charsSinceRecap: long })).toBe(false);
  });
});

describe("cleanRecap", () => {
  test("flattens markdown, a Recap: prefix, quotes, and line breaks", () => {
    expect(cleanRecap('**Recap:** "Done: X.\n\nNext: Y."')).toBe("Done: X. Next: Y.");
    expect(cleanRecap("~ recap: Done: X.")).toBe("Done: X.");
  });

  test("returns null for an empty reply", () => {
    expect(cleanRecap("  \n ")).toBeNull();
  });

  test("caps a runaway reply on a word boundary", () => {
    const cleaned = cleanRecap("word ".repeat(200)) ?? "";
    expect(Array.from(cleaned).length).toBeLessThanOrEqual(MAX_RECAP_CHARS + 1);
    expect(cleaned.endsWith("word…")).toBe(true);
  });
});

describe("transcript formatting", () => {
  test("appends the recap after the reply with the [recap] marker", () => {
    expect(formatRecapForTranscript("Hero is done.", RECAP)).toBe(`Hero is done.\n\n[recap] ${RECAP}`);
    expect(formatRecapForTranscript("Hero is done.", null)).toBe("Hero is done.");
  });

  test("the resume note carries the recap, and is empty without one", () => {
    expect(buildRecapTurnNote(RECAP)).toContain(`[recap] ${RECAP}`);
    expect(buildRecapTurnNote(null)).toBe("");
  });

  test("readRecap only admits a non-empty string", () => {
    expect(readRecap({ recap: ` ${RECAP} ` })).toBe(RECAP);
    expect(readRecap({ recap: 3 })).toBeNull();
    expect(readRecap({ recap: "" })).toBeNull();
    expect(readRecap(null)).toBeNull();
  });
});

describe("finalAgentReplies", () => {
  test("counts only the last assistant message of each turn", () => {
    const rows = [
      { id: "u1", session_id: "s", role: "user", content: { text: "hi" } },
      { id: "a1", session_id: "s", role: "assistant", content: { text: "working" } },
      { id: "a2", session_id: "s", role: "assistant", content: { text: "done" } },
      { id: "u2", session_id: "s", role: "user", content: { text: "more" } },
      { id: "a3", session_id: "s", role: "assistant", content: JSON.stringify({ text: "ok", recap: RECAP }) },
    ];
    expect(finalAgentReplies(rows)).toEqual([
      { id: "a2", sessionId: "s", recap: null, chars: 4 },
      { id: "a3", sessionId: "s", recap: RECAP, chars: 2 },
    ]);
  });
});

describe("recapProgress", () => {
  const reply = (id: string, chars: number, recap: string | null = null) => ({ id, sessionId: "s", recap, chars });

  test("counts from the chat start when there is no recap yet", () => {
    expect(recapProgress([reply("a", 100), reply("b", 200)])).toEqual({ repliesSinceRecap: 2, charsSinceRecap: 300 });
  });

  test("counts only the replies after the newest recap", () => {
    const replies = [reply("a", 100), reply("b", 900, RECAP), reply("c", 50), reply("d", 70)];
    expect(recapProgress(replies)).toEqual({ repliesSinceRecap: 2, charsSinceRecap: 120 });
  });
});

/** A reply long enough that RECAP_MIN_REPLIES of them clear the text threshold. */
const LONG_REPLY = "x".repeat(Math.ceil(RECAP_MIN_REPLY_CHARS / RECAP_MIN_REPLIES));

function chatRows(turns: number, lastRecap?: string, replyText = LONG_REPLY) {
  return Array.from({ length: turns }, (_, i) => [
    { id: `u${i}`, session_id: "sess-1", role: "user", content: { type: "message", text: `ask ${i}` } },
    {
      id: `a${i}`,
      session_id: "sess-1",
      role: "assistant",
      content: { type: "message", text: replyText, ...(i === turns - 1 && lastRecap ? { recap: lastRecap } : {}) },
    },
  ]).flat();
}

function harness(rows: unknown[], reply = RECAP, updateRows: unknown[] = [{ id: "x" }], stopReason = "end_turn") {
  const calls: { sql: string; params: unknown[] }[] = [];
  const sideEvents: { sessionId: string; event: unknown }[] = [];
  const requests: { system?: unknown; max_tokens: number }[] = [];
  let modelCalls = 0;
  const client: AnthropicLike = {
    messages: {
      create: async (args) => {
        modelCalls += 1;
        requests.push(args);
        return { content: [{ type: "text", text: reply }], stop_reason: stopReason } as never;
      },
    },
  };
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes("UPDATE agent_messages")) return { rows: updateRows };
      return { rows };
    },
  };
  const bus = { publishSide: (sessionId: string, event: unknown) => sideEvents.push({ sessionId, event }) };
  return {
    deps: { pool: pool as never, bus: bus as never, client },
    calls,
    sideEvents,
    requests,
    modelCalls: () => modelCalls,
  };
}

const input = { taskId: "task-1", sessionId: "sess-1" };

describe("maybeRecordChatRecap", () => {
  test("stores and publishes a recap once a long chat reaches enough replies", async () => {
    const h = harness(chatRows(RECAP_MIN_REPLIES));
    expect(await maybeRecordChatRecap(h.deps, input)).toBe(RECAP);
    const update = h.calls.find((c) => c.sql.includes("UPDATE agent_messages"));
    expect(update?.params).toEqual([`a${RECAP_MIN_REPLIES - 1}`, RECAP]);
    expect(update?.sql).toContain("NOT (content ? 'recap')");
    expect(h.sideEvents).toEqual([
      {
        sessionId: "sess-1",
        event: { type: MESSAGE_RECAP_EVENT_TYPE, payload: { message_id: `a${RECAP_MIN_REPLIES - 1}`, recap: RECAP } },
      },
    ]);
  });

  test("does nothing before enough replies, or in a quick chat of short replies", async () => {
    for (const rows of [chatRows(RECAP_MIN_REPLIES - 1), chatRows(8, undefined, "Sure, done.")]) {
      const h = harness(rows);
      expect(await maybeRecordChatRecap(h.deps, input)).toBeNull();
      expect(h.modelCalls()).toBe(0);
    }
  });

  test("asks the model for the short Done / Next form", async () => {
    const h = harness(chatRows(RECAP_MIN_REPLIES));
    await maybeRecordChatRecap(h.deps, input);
    expect(String(h.requests[0]?.system)).toContain("Done: <what is finished>. Next:");
    expect(h.requests[0]?.max_tokens).toBeLessThanOrEqual(120);
  });

  test("counts again from the previous recap", async () => {
    const earlier = chatRows(2, RECAP).map((row) => ({ ...row, id: `old-${row.id}` }));
    const tooFew = harness([...earlier, ...chatRows(RECAP_MIN_REPLIES - 1)]);
    expect(await maybeRecordChatRecap(tooFew.deps, input)).toBeNull();
    expect(tooFew.modelCalls()).toBe(0);
    const enough = harness([...earlier, ...chatRows(RECAP_MIN_REPLIES)]);
    expect(await maybeRecordChatRecap(enough.deps, input)).toBe(RECAP);
  });

  test("drops a recap the model cut off at its token limit", async () => {
    const h = harness(chatRows(RECAP_MIN_REPLIES), "Done: the page. Next: pick", [{ id: "x" }], "max_tokens");
    expect(await maybeRecordChatRecap(h.deps, input)).toBeNull();
    expect(h.calls.some((c) => c.sql.includes("UPDATE agent_messages"))).toBe(false);
  });

  test("never writes a second recap onto a reply that has one", async () => {
    const h = harness(chatRows(RECAP_MIN_REPLIES, RECAP));
    expect(await maybeRecordChatRecap(h.deps, input)).toBeNull();
    expect(h.modelCalls()).toBe(0);
  });

  test("does not publish when a parallel run stored the recap first", async () => {
    const h = harness(chatRows(RECAP_MIN_REPLIES), RECAP, []);
    expect(await maybeRecordChatRecap(h.deps, input)).toBeNull();
    expect(h.sideEvents).toEqual([]);
  });

  test("fails soft when the model call throws", async () => {
    const h = harness(chatRows(RECAP_MIN_REPLIES));
    h.deps.client = {
      messages: {
        create: async () => {
          throw new Error("rate limited");
        },
      },
    };
    expect(await maybeRecordChatRecap(h.deps, input)).toBeNull();
    expect(h.sideEvents).toEqual([]);
  });

  test("loadLatestReplyRecap reads the newest reply's recap", async () => {
    const pool = { query: async () => ({ rows: [{ content: { text: "ok", recap: RECAP } }] }) };
    expect(await loadLatestReplyRecap(pool as never, "task-1")).toBe(RECAP);
    const empty = { query: async () => ({ rows: [] }) };
    expect(await loadLatestReplyRecap(empty as never, "task-1")).toBeNull();
  });
});

describe("display serializer", () => {
  test("exposes the recap on an assistant reply only", () => {
    const base = {
      id: "m1",
      sessionId: "sess-1",
      sessionCreatedAt: new Date(),
      epochIndex: 1,
      seq: 2,
      messageType: "message",
      parentId: null,
      subagentId: null,
      createdAt: new Date(),
      pairedToolResultContent: null,
      settlement: null,
    };
    const assistant = serializeTaskConversationRow({
      ...base,
      role: "assistant",
      content: { type: "message", role: "assistant", text: "Hero is done.", recap: RECAP },
    } as never);
    expect(assistant).toMatchObject({ type: "message", recap: RECAP });
    const user = serializeTaskConversationRow({
      ...base,
      role: "user",
      content: { type: "message", role: "user", text: "hi", recap: RECAP },
    } as never);
    expect(user && "recap" in user).toBe(false);
  });
});
