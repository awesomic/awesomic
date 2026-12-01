/**
 * Every upload a prompt composer gives up on reaches Sentry with who, which
 * file, the step and the reason (issue #5038), and nothing more.
 *
 * Same harness as `sentry-user-identity.test.ts`: the real client, with its
 * events read before they leave.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { Event } from "@sentry/react";
import * as Sentry from "@sentry/react";
import type { AuthUser } from "../../api/auth";
import type { BillingStatus } from "../../api/billing";
import { ApiError } from "../../api/client";
import { useAuthStore } from "../../stores/auth-store";
import { useBillingStore } from "../../stores/billing-store";
import { reportHumanMessageFilesRefused, reportHumanMessageSendFailure } from "../human-message-files";
import { UploadTooLargeError } from "../project-files-errors";
import { initSentry } from "../sentry";
import {
  describeUploadError,
  reportUploadFailure,
  UPLOAD_FILE_NAME_MAX_CHARS,
  uploadFailureReasonCode,
} from "../upload-failure-report";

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
  useAuthStore.setState({ user: { id: "user-1", teamId: "team-1" } as AuthUser });
  useBillingStore.setState({
    status: { plan: "pro", status: "active", trial: { state: "none" } } as BillingStatus,
  });
});

async function events(): Promise<Event[]> {
  await Sentry.flush(1000);
  return captured.filter((event) => event.message?.startsWith("Upload "));
}

describe("describeUploadError", () => {
  it("reads a 4xx answer as a refusal with the server's code", () => {
    expect(describeUploadError(new ApiError({ status: 415, body: { error: "unsupported_media_type" } }))).toEqual({
      reason: "unsupported_media_type",
      refused: true,
      httpStatus: 415,
    });
    // A chunk PUT keeps the raw response text.
    expect(describeUploadError(new ApiError({ status: 409, body: '{"error":"chunk_offset_mismatch"}' }))).toMatchObject(
      { reason: "chunk_offset_mismatch", refused: true },
    );
    // A thrown worker error answers with its class name in `error`; the code is in `code`.
    expect(
      describeUploadError(new ApiError({ status: 400, body: { error: "ValidationError", code: "VALIDATION_ERROR" } })),
    ).toMatchObject({ reason: "VALIDATION_ERROR", refused: true });
    // A Talent refusal names its Marketplace code.
    expect(describeUploadError(new ApiError({ status: 422, body: { reason_code: "type_mismatch" } }))).toMatchObject({
      reason: "type_mismatch",
      refused: true,
    });
  });

  it("reads no answer, a 5xx or an unknown throw as a fault", () => {
    expect(describeUploadError(new ApiError({ status: 0, body: "network" }))).toEqual({
      reason: "network",
      refused: false,
      httpStatus: null,
    });
    expect(describeUploadError(new ApiError({ status: 502, body: null }))).toMatchObject({
      reason: "http_502",
      refused: false,
    });
    expect(describeUploadError(new TypeError("Failed to fetch"))).toMatchObject({ reason: "network", refused: false });
    expect(describeUploadError(new DOMException("t", "TimeoutError"))).toMatchObject({ reason: "timeout" });
    // The API client ends its own request timeout with a bare abort(); callers drop their own cancels first.
    expect(describeUploadError(new DOMException("a", "AbortError"))).toMatchObject({
      reason: "timeout",
      refused: false,
    });
    expect(describeUploadError({})).toMatchObject({ reason: "unexpected_error", refused: false });
  });

  it("a picked file the browser can no longer read is a refusal about the file, not a fault", () => {
    for (const name of ["NotReadableError", "NotFoundError"]) {
      expect(describeUploadError(new DOMException("gone", name))).toEqual({
        reason: "file_not_readable",
        refused: true,
        httpStatus: null,
      });
    }
  });

  it("after upload start accepted the file, a 4xx is a protocol fault, not a refusal", () => {
    const checksum = new ApiError({ status: 422, body: '{"error":"chunk_checksum_mismatch"}' });
    expect(describeUploadError(checksum, "chunk_put")).toEqual({
      reason: "chunk_checksum_mismatch",
      refused: false,
      httpStatus: 422,
    });
    expect(
      describeUploadError(new ApiError({ status: 410, body: { error: "upload_expired" } }), "complete"),
    ).toMatchObject({ reason: "upload_expired", refused: false });
    // Upload start judges the file itself: its 4xx stays a refusal.
    expect(
      describeUploadError(new ApiError({ status: 415, body: { error: "unsupported_media_type" } }), "upload_init"),
    ).toMatchObject({ refused: true });
    // A refusal about the file found at assembly carries no status and stays one.
    expect(describeUploadError(new Error("invalid_svg: forbidden element: script"), "assembly")).toMatchObject({
      reason: "invalid_svg",
      refused: true,
    });
  });

  it("keeps a browser refusal and an internal code apart", () => {
    expect(describeUploadError(new UploadTooLargeError())).toEqual({
      reason: "file_too_large",
      refused: true,
      httpStatus: 413,
    });
    expect(describeUploadError(new Error("unsupported_file_type: README has no recognised extension"))).toMatchObject({
      reason: "unsupported_file_type",
      refused: true,
    });
    expect(describeUploadError(new Error("assembly_verification_failed"))).toMatchObject({
      reason: "assembly_verification_failed",
      refused: false,
    });
    // A sentence is not a code.
    expect(describeUploadError(new Error("Something went wrong"))).toMatchObject({ reason: "unexpected_error" });
  });

  it("turns any reason into a short groupable code", () => {
    expect(uploadFailureReasonCode("Type Not Allowed")).toBe("type_not_allowed");
    expect(uploadFailureReasonCode("x".repeat(200))).toHaveLength(80);
    expect(uploadFailureReasonCode(undefined)).toBe("unknown");
  });
});

describe("reportUploadFailure", () => {
  it("files a refusal at warning, with the account, the task and the file", async () => {
    reportUploadFailure({
      stage: "upload_init",
      reason: "unsupported_media_type",
      refused: true,
      files: [new File(["abc"], "Flare brief.pdf", { type: "application/pdf" })],
      taskKind: "agent",
      taskId: "task-1",
      projectId: "project-1",
      uploadPurpose: "chat_attachment",
      attemptId: "attempt-1",
      httpStatus: 415,
    });

    const [event, ...rest] = await events();
    expect(rest).toHaveLength(0);
    expect(event?.level).toBe("warning");
    expect(event?.message).toBe("Upload refused (browser): upload_init unsupported_media_type · attempt-1");
    expect(event?.fingerprint).toEqual(["Upload refused (browser): upload_init unsupported_media_type"]);
    expect(event?.tags).toMatchObject({
      upload_stage: "upload_init",
      upload_reason: "unsupported_media_type",
      task_kind: "agent",
      task_id: "task-1",
      project_id: "project-1",
      upload_attempt_id: "attempt-1",
      http_status: "415",
      user_id: "user-1",
      team_id: "team-1",
      plan: "pro",
      subscription_status: "active",
      trial_state: "none",
      file_count: "1",
      file_name: "Flare brief.pdf",
      file_extension: "pdf",
      file_mime_type: "application/pdf",
      file_size_bytes: "3",
    });
    expect(event?.tags).not.toHaveProperty("provider");
  });

  it("two different files refused in a row both arrive, grouped into one Issue", async () => {
    for (const name of ["IMG_0001.HEIC", "IMG_0002.HEIC"]) {
      reportUploadFailure({
        stage: "client_check",
        reason: "type_not_allowed",
        refused: true,
        files: [new File(["a"], name)],
      });
    }
    const reported = await events();
    expect(reported.map((event) => event.tags?.file_name)).toEqual(["IMG_0001.HEIC", "IMG_0002.HEIC"]);
    expect(reported.map((event) => event.fingerprint)).toEqual([
      ["Upload refused (browser): client_check type_not_allowed"],
      ["Upload refused (browser): client_check type_not_allowed"],
    ]);
  });

  it("files a fault at error", async () => {
    reportUploadFailure({ stage: "chunk_put", reason: "network", refused: false, files: [] });
    const [event] = await events();
    expect(event?.level).toBe("error");
  });

  it("sends a trimmed name, extension, type and size per file, never the contents", async () => {
    const secret = "file contents that must stay home";
    reportUploadFailure({
      stage: "client_check",
      reason: "too_many_files",
      refused: true,
      files: [new File([secret], `${"n".repeat(300)}.png`, { type: "" }), new File([secret], "b.jpg")],
    });
    const [event] = await events();
    const files = event?.contexts?.upload_files as Record<string, Record<string, unknown>>;
    expect(Object.keys(files)).toEqual(["file_1", "file_2"]);
    expect(Object.keys(files.file_1 ?? {}).sort()).toEqual([
      "file_extension",
      "file_mime_type",
      "file_name",
      "file_size_bytes",
    ]);
    expect(String(files.file_1?.file_name)).toHaveLength(UPLOAD_FILE_NAME_MAX_CHARS);
    // The browser could not tell the type: that is shown, not left blank.
    expect(files.file_1?.file_mime_type).toBe("(none)");
    expect(JSON.stringify(event)).not.toContain(secret);
  });
});

describe("Talent chat reports", () => {
  it("files one event per refusal reason for files the composer left out", async () => {
    reportHumanMessageFilesRefused("human_1", [
      { file: new File(["a"], "IMG_0001.HEIC"), reason: "type_not_allowed" },
      { file: new File(["a"], "IMG_0002.HEIC"), reason: "type_not_allowed" },
      { file: new File(["a"], "clip.mov"), reason: "file_too_large" },
    ]);
    const reported = await events();
    expect(reported.map((event) => [event.tags?.upload_reason, event.tags?.file_count])).toEqual([
      ["type_not_allowed", "2"],
      ["file_too_large", "1"],
    ]);
    expect(reported[0]?.tags).toMatchObject({ task_kind: "talent", task_id: "human_1", upload_stage: "client_check" });
  });

  it("files a refused send under its Idempotency-Key with the Marketplace code", async () => {
    reportHumanMessageSendFailure(
      "human_1",
      [new File(["a"], "clip.mp4", { type: "video/mp4" })],
      "message-key",
      new ApiError({ status: 422, body: { reason_code: "type_mismatch", reason: "…" } }),
    );
    const [event] = await events();
    expect(event?.level).toBe("warning");
    expect(event?.tags).toMatchObject({
      upload_stage: "talent_send",
      upload_reason: "type_mismatch",
      upload_attempt_id: "message-key",
    });
  });

  it("an automatic resend that fails the same way is not reported again", async () => {
    const outage = () => new ApiError({ status: 503, body: null });
    const files = [new File(["a"], "deck.pdf")];
    reportHumanMessageSendFailure("human_1", files, "resend-key", outage());
    reportHumanMessageSendFailure("human_1", files, "resend-key", outage());
    reportHumanMessageSendFailure(
      "human_1",
      files,
      "resend-key",
      new ApiError({ status: 422, body: { reason_code: "x" } }),
    );
    expect((await events()).map((event) => event.tags?.upload_reason)).toEqual(["http_503", "x"]);
  });

  it("a message without files is not an upload", async () => {
    reportHumanMessageSendFailure("human_1", [], "k", new ApiError({ status: 500, body: null }));
    expect(await events()).toHaveLength(0);
  });
});
