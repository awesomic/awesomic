import { expect, test } from "bun:test";
import type { Msg } from "../../../api/chat-v1-types";
import { chatDraftAgent, chatDraftNeedsProject, isDisconnectedDmError, submitChatDraft } from "./chat-draft";

test("retry after failed admission reuses committed message and same client id", async () => {
  const attempt = { fingerprint: "hello", id: "stable-id" };
  let sends = 0,
    runs = 0;
  const deps = {
    send: async (_id: string, input: { id: string }) => {
      sends++;
      expect(input.id).toBe("stable-id");
      return { message: { id: "stable-id" } as Msg };
    },
    run: async () => {
      if (++runs === 1) throw Error("quota");
      return { threadId: "thread" };
    },
  };
  await expect(submitChatDraft(attempt, "chat", "hello", [], [], { provider: "codex" }, deps)).rejects.toThrow("quota");
  expect(await submitChatDraft(attempt, "chat", "hello", [], [], { provider: "codex" }, deps)).toMatchObject({
    threadId: "thread",
  });
  expect(sends).toBe(1);
  expect(runs).toBe(2);
});
test("plain message never submits a turn", async () => {
  const result = await submitChatDraft({ fingerprint: "hello", id: "id" }, "chat", "hello", [], [], null, {
    send: async () => ({ message: { id: "id" } as Msg }),
    run: async () => {
      throw Error("must not run");
    },
  });
  expect(result.threadId).toBeUndefined();
});

test("only explicit NOT_CONNECTED denial disables DM sending", () => {
  expect(isDisconnectedDmError({ status: 403, body: { code: "NOT_CONNECTED" } })).toBe(true);
  expect(isDisconnectedDmError({ status: 403, body: { code: "NOT_A_MEMBER" } })).toBe(false);
  expect(isDisconnectedDmError({ status: 500, body: { code: "NOT_CONNECTED" } })).toBe(false);
});

test("attachment ids ride on the message, only when present", async () => {
  const sent: unknown[] = [];
  const send = async (_id: string, input: unknown) => {
    sent.push(input);
    return { message: { id: "id" } as Msg };
  };
  const run = async () => ({ threadId: "t" });
  await submitChatDraft({ fingerprint: "a", id: "a" }, "chat", "", [], ["f1", "f2"], null, { send, run });
  await submitChatDraft({ fingerprint: "b", id: "b" }, "chat", "hi", [], [], null, { send, run });
  expect(sent).toEqual([
    { id: "a", body: "", mentionedUserIds: [], attachments: [{ fileId: "f1" }, { fileId: "f2" }] },
    { id: "b", body: "hi", mentionedUserIds: [] },
  ]);
});

test("an agent thread reply reaches the thread's agent; groups and DMs need a picked agent", () => {
  expect(chatDraftAgent({ kind: "thread" }, null, "hi")).toEqual({});
  expect(chatDraftAgent({ kind: "thread", canRunAgents: false }, null, "hi")).toBeNull();
  expect(chatDraftAgent({ kind: "group_chat" }, null, "hi")).toBeNull();
  expect(chatDraftAgent({ kind: "group_chat" }, { provider: "codex" }, "hi")).toEqual({ provider: "codex" });
  expect(chatDraftAgent({ kind: "dm" }, { provider: "codex" }, "hi")).toBeNull();
});

test("a files-only thread reply posts as a plain message and starts no agent turn", async () => {
  const turn = chatDraftAgent({ kind: "thread" }, null, "  ");
  expect(turn).toBeNull();
  const result = await submitChatDraft({ fingerprint: "f", id: "f" }, "thread", "", [], ["f1"], turn, {
    send: async () => ({ message: { id: "f" } as Msg }),
    run: async () => {
      throw Error("must not run");
    },
  });
  expect(result).toEqual({ message: { id: "f" } as Msg });
});

test("a reply sends its original's id with the message, and a plain send carries none", async () => {
  const inputs: unknown[] = [];
  const deps = {
    send: async (_id: string, input: unknown) => {
      inputs.push(input);
      return { message: { id: "x" } as Msg };
    },
    run: async () => ({ threadId: "t" }),
  };
  await submitChatDraft({ fingerprint: "a", id: "a" }, "chat", "yes", [], [], null, deps, "original");
  await submitChatDraft({ fingerprint: "b", id: "b" }, "chat", "no", [], [], null, deps);
  expect(inputs[0]).toMatchObject({ id: "a", replyToMessageId: "original" });
  expect(inputs[1]).not.toHaveProperty("replyToMessageId");
});

test("an agent call in a group without a project waits for one; people messages and threads do not", () => {
  const agent = { provider: "claude" as const, model: "claude-opus-5-5" };
  expect(chatDraftNeedsProject({ kind: "group_chat", project: null }, agent)).toBe(true);
  expect(chatDraftNeedsProject({ kind: "group_chat", project: null }, null)).toBe(false);
  expect(chatDraftNeedsProject({ kind: "group_chat", project: { id: "p" } }, agent)).toBe(false);
  expect(chatDraftNeedsProject({ kind: "thread", project: null }, agent)).toBe(false);
});
