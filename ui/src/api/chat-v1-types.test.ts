import { describe, expect, it } from "bun:test";
import { camelToSnake, snakeToCamel } from "./case";
import type { Msg } from "./chat-v1-types";

describe("Chat v1 contract", () => {
  it("round-trips a nested message fixture through the API case boundary", () => {
    const ui: Msg = {
      id: "m1",
      chatId: "c1",
      source: "person",
      author: { kind: "person", id: "u1", name: "Ana", avatarUrl: null },
      body: "hi",
      mentions: [{ userId: "u2", name: "Nick" }],
      createdAt: "2026-01-01T00:00:00Z",
      editedAt: null,
      deleted: false,
      thread: {
        id: "t1",
        run: {
          taskId: "t1",
          status: "needsInput",
          cause: null,
          steps: 2,
          agent: { provider: "mgr", model: "opus" },
          pendingQuestions: 1,
          turnAuthorId: "u1",
          forYou: true,
          startedAt: "2026-01-01T00:00:00Z",
          settledAt: null,
          rev: 1,
        },
      },
    };
    expect(snakeToCamel<Msg>(camelToSnake(ui))).toEqual(ui);
  });
});
