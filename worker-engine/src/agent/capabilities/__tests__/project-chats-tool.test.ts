import { describe, expect, test } from "bun:test";
import { PROJECT_CHATS_WRITES_PER_TURN } from "@/projects/project-chats.ts";
import { PROJECT_CHATS_READ_SCHEMA, PROJECT_CHATS_TOOL_DESCRIPTIONS } from "../project-chats-tool.ts";

describe("post_message tells the agent its limits before it hits them", () => {
  // On 18–19.10 three chats lost a step to rules the tool never mentioned: a
  // worker chat started by the coordinator's post tried to post back, and a
  // coordinator ran out of posts for its turn.
  test("a chat started by another chat's post answers in its own chat", () => {
    expect(PROJECT_CHATS_TOOL_DESCRIPTIONS.post).toContain("cannot post onward");
    expect(PROJECT_CHATS_TOOL_DESCRIPTIONS.post).toContain("it cannot post back to you");
  });

  // The cap counts writes, not chats: a coordinator that plans for 10 new
  // worker chats is refused at the sixth, because creating one and posting the
  // task into it are two writes.
  test("one turn's posts and new chats share one limit of writes, sub-agents included", () => {
    expect(PROJECT_CHATS_TOOL_DESCRIPTIONS.post).toContain(
      `at most ${PROJECT_CHATS_WRITES_PER_TURN} posts and new chats in total, its sub-agents included`,
    );
    expect(PROJECT_CHATS_TOOL_DESCRIPTIONS.post).toContain("creating a chat and then posting into it uses 2");
    expect(PROJECT_CHATS_TOOL_DESCRIPTIONS.create).toContain("same per-turn limit as `post_message`");
  });
});

describe("read_chat claims a pasted Studio chat link", () => {
  test("a /tasks/<uuid> link is the chat_id, from any project, never a page to browse", () => {
    expect(PROJECT_CHATS_TOOL_DESCRIPTIONS.read).toContain(
      "`/tasks/<uuid>` names a chat: that `<uuid>` IS the `chat_id`",
    );
    expect(PROJECT_CHATS_TOOL_DESCRIPTIONS.read).toContain("in this project or another");
    expect(PROJECT_CHATS_TOOL_DESCRIPTIONS.read).toContain("Do not open it in a browser or web fetch");
    expect(PROJECT_CHATS_READ_SCHEMA.chat_id.description).toContain("/tasks/<uuid>");
  });
});
