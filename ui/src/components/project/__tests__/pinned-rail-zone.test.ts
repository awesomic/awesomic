import { describe, expect, test } from "bun:test";
import { pinnedRailIncludes } from "../PersonalPinnedRail";

describe("pinnedRailIncludes", () => {
  test("Chats' Pinned holds every pinned chat: agent chats, direct messages and groups", () => {
    expect(pinnedRailIncludes("messages", "agent")).toBe(true);
    expect(pinnedRailIncludes("messages", "dm")).toBe(true);
    expect(pinnedRailIncludes("messages", "group_chat")).toBe(true);
  });
  test("Tasks' Pinned keeps only the agent chats", () => {
    expect(pinnedRailIncludes("tasks", "agent")).toBe(true);
    expect(pinnedRailIncludes("tasks", "dm")).toBe(false);
    expect(pinnedRailIncludes("tasks", "group_chat")).toBe(false);
  });
});
