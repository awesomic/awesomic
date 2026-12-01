import { describe, expect, mock, test } from "bun:test";

const createTeammateTask = mock(async (_input: unknown) => ({
  taskId: "task-1",
  sessionId: "session-1",
  addedToProject: false,
}));
mock.module("@/api/teammate-tasks", () => ({ createTeammateTask }));
const toasts: string[] = [];
mock.module("sonner", () => ({ toast: { success: (message: string) => toasts.push(message) } }));
const { sendTeammateTask, teammateTaskSentMessage, TEAMMATE_BODY_REQUIRED, TEAMMATE_CHIPS_UNSUPPORTED } = await import(
  "../teammate-task-submission"
);

const ada = { id: "user-2", name: "Ada Lovelace", isViewer: false };

describe("sendTeammateTask", () => {
  test("creates the task for the picked teammate with the client's text and key, then says they were notified", async () => {
    toasts.length = 0;
    const result = await sendTeammateTask({
      projectId: "project-1",
      idempotencyKey: "key-1",
      assignee: ada,
      addToProject: true,
      body: "Review the homepage copy",
      chipCount: 0,
    });
    expect(createTeammateTask.mock.calls[0]?.[0]).toEqual({
      projectId: "project-1",
      assigneeId: "user-2",
      body: "Review the homepage copy",
      idempotencyKey: "key-1",
      addToProject: true,
    });
    expect(result).toEqual({ taskId: "task-1" });
    expect(toasts).toEqual(["Assigned to Ada Lovelace — they've been notified."]);
  });

  test("uploads new files to the project and carries them, with existing project files, on the task", async () => {
    createTeammateTask.mockClear();
    const uploaded: string[] = [];
    const upload = mock(async (_projectId: string, file: File) => {
      uploaded.push(file.name);
      return { id: `file-${uploaded.length}`, mimeType: file.type };
    });
    await sendTeammateTask({
      projectId: "project-1",
      idempotencyKey: "key-3",
      assignee: ada,
      addToProject: false,
      body: "Use these",
      files: [
        { file: new File(["png"], "image.png", { type: "image/png" }) },
        { file: new File(["pdf"], "brief.pdf", { type: "application/pdf" }) },
        { existing: { fileId: "file-existing", name: "logo.svg", mimeType: "image/svg+xml", isImage: true } },
      ],
      chipCount: 0,
      upload,
    });
    expect(uploaded).toEqual(["image.png", "brief.pdf"]);
    expect((createTeammateTask.mock.calls[0]?.[0] as { attachments: unknown }).attachments).toEqual([
      { type: "image", fileId: "file-1" },
      { type: "file", fileId: "file-2" },
      { type: "image", fileId: "file-existing" },
    ]);
  });

  test("a retry after a failed send reuses the files it already uploaded", async () => {
    createTeammateTask.mockClear();
    const upload = mock(async (_projectId: string, file: File) => ({ id: `up-${file.name}`, mimeType: file.type }));
    const uploadCache = new WeakMap();
    const file = new File(["png"], "image.png", { type: "image/png" });
    const input = {
      projectId: "project-1",
      idempotencyKey: "key-r",
      assignee: ada,
      addToProject: false,
      body: "Retry me",
      files: [{ file }],
      chipCount: 0,
      upload,
      uploadCache,
    };
    createTeammateTask.mockImplementationOnce(async () => {
      throw new Error("network");
    });
    await expect(sendTeammateTask(input)).rejects.toThrow("network");
    await sendTeammateTask(input);
    expect(upload).toHaveBeenCalledTimes(1);
    expect((createTeammateTask.mock.calls[1]?.[0] as { attachments: unknown }).attachments).toEqual([
      { type: "image", fileId: "up-image.png" },
    ]);
  });

  test("a send the server refuses removes the files it uploaded, and a retry uploads afresh", async () => {
    createTeammateTask.mockClear();
    const { ApiError } = await import("@/api/client");
    const upload = mock(async (_projectId: string, file: File) => ({ id: `up-${file.name}`, mimeType: file.type }));
    const removed: string[] = [];
    const remove = mock(async (fileId: string) => {
      removed.push(fileId);
    });
    const uploadCache = new WeakMap();
    const input = {
      projectId: "project-1",
      idempotencyKey: "key-refused",
      assignee: ada,
      addToProject: false,
      body: "Refuse me",
      files: [
        { file: new File(["png"], "image.png", { type: "image/png" }) },
        { existing: { fileId: "file-existing", name: "logo.svg", mimeType: "image/svg+xml", isImage: true } },
      ],
      chipCount: 0,
      upload,
      uploadCache,
      remove,
    };
    createTeammateTask.mockImplementationOnce(async () => {
      throw new ApiError({ status: 403, body: { error: "You can only view this project" } });
    });
    await expect(sendTeammateTask(input)).rejects.toThrow();
    // Only the fresh upload goes; the project's existing file is never touched.
    expect(removed).toEqual(["up-image.png"]);
    await sendTeammateTask(input);
    expect(upload).toHaveBeenCalledTimes(2);
  });

  test("a 401 or 429 keeps the uploaded files: a retried request may already have created the task", async () => {
    const { ApiError } = await import("@/api/client");
    for (const status of [401, 429]) {
      createTeammateTask.mockClear();
      const remove = mock(async () => undefined);
      createTeammateTask.mockImplementationOnce(async () => {
        throw new ApiError({ status, body: {} });
      });
      await expect(
        sendTeammateTask({
          projectId: "project-1",
          idempotencyKey: `key-${status}`,
          assignee: ada,
          addToProject: false,
          body: "x",
          files: [{ file: new File(["x"], "x.png", { type: "image/png" }) }],
          chipCount: 0,
          upload: async () => ({ id: "up-x", mimeType: "image/png" }),
          remove,
        }),
      ).rejects.toThrow();
      expect(remove).not.toHaveBeenCalled();
    }
  });

  test("a network failure keeps the uploaded files, since the task may exist", async () => {
    createTeammateTask.mockClear();
    const remove = mock(async () => undefined);
    createTeammateTask.mockImplementationOnce(async () => {
      throw new Error("network");
    });
    await expect(
      sendTeammateTask({
        projectId: "project-1",
        idempotencyKey: "key-net",
        assignee: ada,
        addToProject: false,
        body: "x",
        files: [{ file: new File(["x"], "x.png", { type: "image/png" }) }],
        chipCount: 0,
        upload: async () => ({ id: "up-x", mimeType: "image/png" }),
        remove,
      }),
    ).rejects.toThrow("network");
    expect(remove).not.toHaveBeenCalled();
  });

  test("refuses Explore chips before uploading or writing anything", async () => {
    createTeammateTask.mockClear();
    const upload = mock(async () => ({ id: "never", mimeType: null }));
    await expect(
      sendTeammateTask({
        projectId: "project-1",
        idempotencyKey: "key-2",
        assignee: ada,
        addToProject: false,
        body: "x",
        files: [{ file: new File(["x"], "x.png", { type: "image/png" }) }],
        chipCount: 1,
        upload,
      }),
    ).rejects.toThrow(TEAMMATE_CHIPS_UNSUPPORTED);
    expect(upload).not.toHaveBeenCalled();
    expect(createTeammateTask).not.toHaveBeenCalled();
  });

  test("refuses an empty request before writing anything", async () => {
    createTeammateTask.mockClear();
    await expect(
      sendTeammateTask({
        projectId: "p",
        idempotencyKey: "k",
        assignee: ada,
        addToProject: false,
        body: "   ",
        chipCount: 0,
      }),
    ).rejects.toThrow(TEAMMATE_BODY_REQUIRED);
    expect(createTeammateTask).not.toHaveBeenCalled();
  });
});

test("a task for yourself is added to your tasks", () => {
  expect(teammateTaskSentMessage({ name: "Me", isViewer: true })).toBe("Added to your tasks.");
});

test("a send drops the project's cached roster, so the next composer reads access afresh", async () => {
  const { readCachedTeamRoster, teamRosterCacheKey, writeCachedTeamRoster } = await import("@/lib/teammate-roster");
  const key = teamRosterCacheKey("team-1", "me", "project-9");
  writeCachedTeamRoster(key, { teammates: [], viewerCanAddToProject: false });
  await sendTeammateTask({
    projectId: "project-9",
    idempotencyKey: "key-9",
    assignee: ada,
    addToProject: false,
    body: "Hi",
    chipCount: 0,
  });
  expect(readCachedTeamRoster(key)).toBeUndefined();
});
