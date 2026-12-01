import { expect, test } from "bun:test";
import type { ThreadTimelineMessage } from "../../api/chat-agent";
import { mergeThreadItems, threadAgentName, threadParentRedirect, visibleThreadItems } from "./thread-page-model";

const item = (id: string, body = id) => ({ id, origin: "chat", createdAt: id, body }) as ThreadTimelineMessage;
test("refresh after loading earlier keeps old pages and replaces matching newest rows", () => {
  const merged = mergeThreadItems([item("1"), item("2"), item("3")], [item("3", "edited"), item("4")]);
  expect(merged.map((i) => i.id)).toEqual(["1", "2", "3", "4"]);
  expect(merged[2]?.body).toBe("edited");
});

test("deep-linked threads replace unrelated group context with their actual parent", () => {
  expect(threadParentRedirect("wrong", "real", "thread")).toBe("/chats/real?thread=thread");
  expect(threadParentRedirect("real", "real", "thread")).toBeNull();
  expect(threadParentRedirect("wrong", undefined, "orphan")).toBe("/chats/orphan");
});

test("composer names the run provider before the first agent message", () => {
  const run = { agent: { provider: "claude" } } as import("../../api/chat-v1-types").RunSummary;
  expect(threadAgentName([], run)).toBe("Claude");
  expect(threadAgentName([], null)).toBe("Agent");
});

test("a failed run shows the prompt once and its error, not empty lifecycle rows", () => {
  const root = { id: "root", body: "Summarize the plan" } as import("../../api/chat-v1-types").Msg;
  const agent = (id: string, agentDisplay: unknown, body = "") =>
    ({ id, origin: "agent", source: "agent", createdAt: id, body, agentDisplay }) as ThreadTimelineMessage;
  const items = [
    { id: "p", origin: "agent", source: "person", createdAt: "p", body: "Summarize the plan" } as ThreadTimelineMessage,
    agent("q", { type: "lifecycle", status: "queued" }),
    agent("r", { type: "lifecycle", status: "running" }),
    agent("e", { type: "error", message: "The agent turn failed. Please retry." }),
    agent("x", { type: "lifecycle", status: "error" }),
    agent("m", { type: "message", role: "assistant", text: "Done" }, "Done"),
    {
      id: "p2",
      origin: "agent",
      source: "person",
      createdAt: "p2",
      body: "Summarize the plan",
    } as ThreadTimelineMessage,
  ];
  expect(visibleThreadItems(items, root).map((i) => i.id)).toEqual(["e", "m", "p2"]);
  expect(visibleThreadItems(items, null).map((i) => i.id)).toEqual(["p", "e", "m", "p2"]);
});
