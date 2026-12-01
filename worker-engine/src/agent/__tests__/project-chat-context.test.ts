import { describe, expect, test } from "bun:test";
import { buildProjectChatsPointer } from "../project-chat-context.ts";

describe("project chats pointer", () => {
  test("says how many other chats exist and nothing about them", () => {
    expect(buildProjectChatsPointer(0)).toContain("no other chats yet");
    expect(buildProjectChatsPointer(1)).toContain("This project has 1 other chat.");
    expect(buildProjectChatsPointer(12)).toContain("This project has 12 other chats.");
    expect(buildProjectChatsPointer(12)).toContain("project_chats tools");
  });
});
