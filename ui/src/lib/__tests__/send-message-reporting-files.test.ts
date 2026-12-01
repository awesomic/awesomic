/**
 * A turn that carried attachments and was not accepted is reported as the last step of their
 * upload (issue #5038); the failure still reaches the composer unchanged.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import type { Event } from "@sentry/react";
import * as Sentry from "@sentry/react";
import { ApiError } from "../../api/client";

let answer: () => Promise<unknown> = async () => ({});
const agentSession = await import("../../api/agent-session");
mock.module(new URL("../../api/agent-session.ts", import.meta.url).pathname, () => ({
  ...agentSession,
  sendMessage: () => answer(),
}));
const { sendMessageReportingFiles } = await import("../send-message-reporting-files");
const { initSentry } = await import("../sentry");

let captured: Event[] = [];

beforeAll(() => {
  initSentry({
    dsn: "https://key@example.ingest.sentry.io/1",
    environment: "test",
    release: "test",
    enabled: true,
    tracesSampleRate: 0,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    enableLogs: false,
    sendDefaultPii: false,
  });
  Sentry.getClient()?.on("beforeSendEvent", (event) => {
    captured.push(event);
  });
});

afterAll(async () => {
  await Sentry.flush(1000);
});

beforeEach(() => {
  captured = [];
});

async function events(): Promise<Event[]> {
  await Sentry.flush(1000);
  return captured.filter((event) => event.message?.startsWith("Upload "));
}

const attachment = { type: "file" as const, fileId: "file-1", name: "brief.pdf", mimeType: "application/pdf" };

describe("sendMessageReportingFiles", () => {
  it("reports a refused turn with files under its idempotency key and provider, and rethrows", async () => {
    const refusal = new ApiError({ status: 402, body: { error: "PaymentRequired", code: "BILLING_BLOCKED" } });
    answer = async () => {
      throw refusal;
    };
    await expect(
      sendMessageReportingFiles(
        { taskId: "task-1", content: "hi", provider: "claude", attachments: [attachment] },
        { idempotencyKey: "turn-key" },
      ),
    ).rejects.toBe(refusal);

    const [event, ...rest] = await events();
    expect(rest).toHaveLength(0);
    expect(event?.level).toBe("warning");
    expect(event?.tags).toMatchObject({
      upload_stage: "turn_submit",
      upload_reason: "billing_blocked",
      task_kind: "agent",
      task_id: "task-1",
      provider: "claude",
      upload_attempt_id: "turn-key",
      file_id: "file-1",
      file_name: "brief.pdf",
    });
  });

  it("a turn without files is not an upload and reports nothing", async () => {
    answer = async () => {
      throw new ApiError({ status: 500, body: null });
    };
    await expect(sendMessageReportingFiles({ taskId: "task-1", content: "hi" })).rejects.toBeInstanceOf(ApiError);
    expect(await events()).toHaveLength(0);
  });

  it("an accepted turn reports nothing", async () => {
    answer = async () => ({ sessionId: "s", messageId: "m", queued: false });
    await sendMessageReportingFiles({ taskId: "task-1", content: "hi", attachments: [attachment] });
    expect(await events()).toHaveLength(0);
  });
});
