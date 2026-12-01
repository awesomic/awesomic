import { describe, expect, mock, test } from "bun:test";
import type { PromptAttachment } from "@/api/agent-session";

const calls: string[] = [];
let reused = false;
let briefState: import("@/api/human-task").HumanBriefState = "needs_input";
const actualApi = await import("@/api/human-task");
const createHumanBrief = mock(
  async (projectId: string, key: string, taskTypeId: string | null, preferredTalentId: string | null) => {
    calls.push(`create:${projectId}:${key}:${taskTypeId}:${preferredTalentId}`);
    return { taskId: "task-1", sessionId: "brief-session", state: briefState, reused };
  },
);
let nextHeld: { held?: "billing" } = {};
const sendHumanBriefMessage = mock(
  async (taskId: string, _content: string, _attachments: PromptAttachment[], key: string) => {
    calls.push(`message:${taskId}:${key}`);
    return { sessionId: "session-1", messageId: "message-1", queued: false, ...nextHeld };
  },
);
mock.module("@/api/human-task", () => ({ ...actualApi, createHumanBrief, sendHumanBriefMessage }));
const { sendTalentBrief, talentBriefCreateRefused } = await import("../talent-brief-submission");
const { ApiError } = await import("@/api/client");

describe("sendTalentBrief", () => {
  test("creates the brief pinned to the picked type and talent, then sends the client's text unchanged", async () => {
    const uploads = [{ fileId: "file-1" }] as unknown as PromptAttachment[];

    const result = await sendTalentBrief({
      projectId: "project-1",
      idempotencyKey: "key-1",
      preferredTalentId: "66157",
      taskTypeId: "12866",
      body: "Animate the logo",
      uploads,
    });

    expect(calls).toEqual(["create:project-1:key-1:12866:66157", "message:task-1:key-1:initial"]);
    expect(sendHumanBriefMessage.mock.calls[0]?.[1]).toBe("Animate the logo");
    expect(sendHumanBriefMessage.mock.calls[0]?.[2]).toBe(uploads);
    expect(result).toEqual({ taskId: "task-1", sessionId: "session-1", held: false });
  });

  // Without a plan the server saves the request On hold: the composer opens the task on its banner.
  test("reports a request saved On hold", async () => {
    nextHeld = { held: "billing" };
    const result = await sendTalentBrief({
      projectId: "project-1",
      idempotencyKey: "key-2",
      preferredTalentId: null,
      taskTypeId: null,
      body: "A logo",
      uploads: [],
    });
    expect(result.held).toBe(true);
    nextHeld = {};
  });
});

test("existing saved-task draft and settled brief navigate without duplicate initial text", async () => {
  for (const state of ["needs_input", "matching"] as const) {
    reused = true;
    briefState = state;
    const before = sendHumanBriefMessage.mock.calls.length;
    const result = await sendTalentBrief({
      projectId: "p",
      idempotencyKey: "new-attempt",
      preferredTalentId: null,
      taskTypeId: null,
      body: "same first text",
      uploads: [],
      workItemId: "saved",
    });
    expect(result.taskId).toBe("task-1");
    expect(sendHumanBriefMessage.mock.calls.length).toBe(before);
  }
  reused = false;
  briefState = "needs_input";
});

test("saved-task empty needs_input retry sends typed text", async () => {
  reused = false;
  briefState = "needs_input";
  const before = sendHumanBriefMessage.mock.calls.length;
  await sendTalentBrief({
    projectId: "p",
    idempotencyKey: "empty-retry",
    preferredTalentId: null,
    taskTypeId: null,
    body: "Retry my typed text",
    uploads: [],
    workItemId: "saved",
  });
  expect(sendHumanBriefMessage.mock.calls.length).toBe(before + 1);
  expect(sendHumanBriefMessage.mock.calls.at(-1)?.[1]).toBe("Retry my typed text");
});

// A create whose outcome is unknown keeps its type (#4990): only a definite refusal stored nothing.
describe("talentBriefCreateRefused", () => {
  test("a 4xx answer is a definite refusal", () => {
    for (const status of [400, 403, 409, 422, 429])
      expect(talentBriefCreateRefused(new ApiError({ status }))).toBe(true);
  });

  test("a lost response, a timeout, a server fault or an unreadable body may have created the brief", () => {
    expect(talentBriefCreateRefused(new TypeError("Failed to fetch"))).toBe(false);
    expect(talentBriefCreateRefused(new ApiError({ status: 408 }))).toBe(false);
    expect(talentBriefCreateRefused(new ApiError({ status: 502 }))).toBe(false);
    expect(
      talentBriefCreateRefused(new ApiError({ kind: "schema_mismatch", status: 201, issues: [], received: null })),
    ).toBe(false);
  });
});

test("sendTalentBrief says when the brief exists, before its first message can fail", async () => {
  const onCreated = mock(() => {});
  sendHumanBriefMessage.mockImplementationOnce(async () => {
    expect(onCreated).toHaveBeenCalledTimes(1);
    throw new TypeError("Failed to fetch");
  });
  await expect(
    sendTalentBrief({
      projectId: "project-1",
      idempotencyKey: "key-3",
      preferredTalentId: null,
      taskTypeId: "6",
      body: "Logo",
      uploads: [],
      onCreated,
    }),
  ).rejects.toThrow("Failed to fetch");
  expect(onCreated).toHaveBeenCalledTimes(1);
});
