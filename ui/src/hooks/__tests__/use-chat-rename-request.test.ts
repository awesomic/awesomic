import { describe, expect, test } from "bun:test";
import { chatRenamePolicy } from "../use-chat-rename-request";

const base = { canEdit: true, projectId: "p1", mobileViewport: false, embedded: false, isCommentMode: false };

describe("chatRenamePolicy", () => {
  test("a project editor can rename from the title and the menu on both layouts", () => {
    expect(chatRenamePolicy(base)).toEqual({ canRenameTitle: true, canRenameFromMenu: true });
    expect(chatRenamePolicy({ ...base, mobileViewport: true })).toEqual({
      canRenameTitle: true,
      canRenameFromMenu: true,
    });
  });

  test("a project-less chat follows the chat lists: renameable from the phone menu, not the desktop menu", () => {
    const projectless = { ...base, canEdit: false, projectId: null };
    expect(chatRenamePolicy({ ...projectless, mobileViewport: true })).toEqual({
      canRenameTitle: true,
      canRenameFromMenu: true,
    });
    expect(chatRenamePolicy(projectless)).toEqual({ canRenameTitle: true, canRenameFromMenu: false });
  });

  test("a viewer of a project chat cannot rename", () => {
    expect(chatRenamePolicy({ ...base, canEdit: false })).toEqual({ canRenameTitle: false, canRenameFromMenu: false });
  });

  test("an embedded panel or comment mode never offers Rename in the menu", () => {
    expect(chatRenamePolicy({ ...base, embedded: true }).canRenameFromMenu).toBe(false);
    expect(chatRenamePolicy({ ...base, isCommentMode: true, mobileViewport: true }).canRenameFromMenu).toBe(false);
  });
});
