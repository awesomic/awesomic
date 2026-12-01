import { describe, expect, it } from "bun:test";
import { canEditSessionFile, isSessionFileEditTerminal, resolveChatEditAccess } from "../session-file-edit";

describe("isSessionFileEditTerminal", () => {
  it("rejects every server-owned active-session status", () => {
    expect(isSessionFileEditTerminal("queued")).toBe(false);
    expect(isSessionFileEditTerminal("running")).toBe(false);
    expect(isSessionFileEditTerminal("awaiting_user")).toBe(false);
    expect(isSessionFileEditTerminal("compacting")).toBe(false);
  });

  it("allows terminal session states", () => {
    expect(isSessionFileEditTerminal("idle")).toBe(true);
    expect(isSessionFileEditTerminal("interrupted")).toBe(true);
    expect(isSessionFileEditTerminal("error")).toBe(true);
    expect(isSessionFileEditTerminal("archived")).toBe(true);
  });

  it("fails closed before a status is known", () => {
    expect(isSessionFileEditTerminal(null)).toBe(false);
  });
});

describe("canEditSessionFile", () => {
  it("denies a project viewer even after the session is terminal", () => {
    expect(
      canEditSessionFile({
        sessionId: "session-1",
        status: "idle",
        viewingHistory: false,
        viewingArchivedSession: false,
        currentUserCanEditTask: false,
      }),
    ).toBe(false);
  });

  it("allows an effective project editor after the session is terminal", () => {
    expect(
      canEditSessionFile({
        sessionId: "session-1",
        status: "idle",
        viewingHistory: false,
        viewingArchivedSession: false,
        currentUserCanEditTask: true,
      }),
    ).toBe(true);
  });

  it("denies editing without a session or while viewing history", () => {
    expect(
      canEditSessionFile({
        sessionId: null,
        status: "idle",
        viewingHistory: false,
        viewingArchivedSession: false,
        currentUserCanEditTask: true,
      }),
    ).toBe(false);
    expect(
      canEditSessionFile({
        sessionId: "session-1",
        status: "idle",
        viewingHistory: true,
        viewingArchivedSession: false,
        currentUserCanEditTask: true,
      }),
    ).toBe(false);
  });

  it("denies archived Markdown authority shared by normal and fullscreen previews while keeping active Markdown editable", () => {
    const activePreviewCanEdit = canEditSessionFile({
      sessionId: "session-active",
      status: "idle",
      viewingHistory: false,
      viewingArchivedSession: false,
      currentUserCanEditTask: true,
    });
    const archivedPreviewCanEdit = canEditSessionFile({
      sessionId: "session-active",
      status: "idle",
      viewingHistory: false,
      viewingArchivedSession: true,
      currentUserCanEditTask: true,
    });

    expect(activePreviewCanEdit).toBe(true);
    expect(archivedPreviewCanEdit).toBe(false);
    expect({ normal: archivedPreviewCanEdit, fullscreen: archivedPreviewCanEdit }).toEqual({
      normal: false,
      fullscreen: false,
    });
  });
});

describe("resolveChatEditAccess", () => {
  const projectChat = {
    currentUserId: "user-1",
    currentUserRole: "user",
    projectId: "project-1",
    taskMetadataResolved: true,
  };

  it("follows the current project role, even for the chat's own creator", () => {
    expect(resolveChatEditAccess({ ...projectChat, projectCanEdit: true })).toBe("editor");
    expect(resolveChatEditAccess({ ...projectChat, projectCanEdit: false })).toBe("viewer");
  });

  it("lets a global admin edit any project chat", () => {
    expect(resolveChatEditAccess({ ...projectChat, currentUserRole: "admin", projectCanEdit: false })).toBe("editor");
  });

  it("lets anyone who could open a projectless inbox chat edit it", () => {
    expect(resolveChatEditAccess({ ...projectChat, projectId: null, projectCanEdit: null })).toBe("editor");
  });

  it("stays unknown until the user, the task and the project have loaded", () => {
    expect(resolveChatEditAccess({ ...projectChat, currentUserId: null, projectCanEdit: true })).toBe("unknown");
    expect(resolveChatEditAccess({ ...projectChat, taskMetadataResolved: false, projectCanEdit: true })).toBe(
      "unknown",
    );
    expect(resolveChatEditAccess({ ...projectChat, projectCanEdit: null })).toBe("unknown");
  });
});
