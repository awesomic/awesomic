import { describe, expect, test } from "bun:test";
import { chatEditPermissions } from "../use-chat-edit-access";

const base = {
  currentUserId: "user-1",
  currentUserRole: "user",
  projectId: "project-1",
  taskMetadataResolved: true,
  projectCanEdit: true,
};

describe("chat edit permissions", () => {
  test("a project editor may run the agent and compact", () => {
    expect(chatEditPermissions(base)).toEqual({
      chatEditAccess: "editor",
      canEditChat: true,
      compactionEditPermission: "editor",
    });
  });

  test("a project viewer sees the view-only composer and cannot compact", () => {
    expect(chatEditPermissions({ ...base, projectCanEdit: false })).toEqual({
      chatEditAccess: "viewer",
      canEditChat: false,
      compactionEditPermission: "viewer",
    });
  });

  test("while the task is still loading nothing is decided yet, not view only", () => {
    expect(chatEditPermissions({ ...base, projectId: null, taskMetadataResolved: false })).toEqual({
      chatEditAccess: "unknown",
      canEditChat: false,
      compactionEditPermission: "unknown",
    });
  });

  test("a projectless inbox chat is editable, but compacting it stays view only", () => {
    expect(chatEditPermissions({ ...base, projectId: null, projectCanEdit: null })).toEqual({
      chatEditAccess: "editor",
      canEditChat: true,
      compactionEditPermission: "viewer",
    });
  });

  test("an admin may run the agent in any project chat", () => {
    expect(chatEditPermissions({ ...base, currentUserRole: "admin", projectCanEdit: false }).canEditChat).toBe(true);
  });
});
