/**
 * An agent-chat attachment that does not upload reaches Sentry with its chat
 * and reason; one the composer cancelled does not (issue #5038).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { Event } from "@sentry/react";
import * as Sentry from "@sentry/react";
import { ApiError } from "../../../api/client";
import { initSentry } from "../../../lib/sentry";
import { MAX_UPLOAD_BYTES } from "../../../lib/upload-limits";
import { reportAttachmentsWithoutProject } from "../prompt-attachment-upload-report";
import { uploadPromptAttachmentDraft } from "../use-prompt-attachment-uploads";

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

const file = new File(["%PDF"], "Flare.pdf", { type: "application/pdf" });

describe("uploadPromptAttachmentDraft failure report", () => {
  it("reports a refused attachment with its chat, project and the server's code", async () => {
    const refuse = async () => {
      throw new ApiError({ status: 415, body: { error: "unsupported_media_type" } });
    };
    await expect(
      uploadPromptAttachmentDraft(
        "project-1",
        { id: "d1", file, previewUrl: null },
        refuse,
        undefined,
        "chat_attachment",
        "task-9",
      ),
    ).rejects.toThrow("Flare.pdf can't be attached");

    const [event, ...rest] = await events();
    expect(rest).toHaveLength(0);
    expect(event?.level).toBe("warning");
    expect(event?.tags).toMatchObject({
      upload_reason: "unsupported_media_type",
      task_kind: "agent",
      task_id: "task-9",
      project_id: "project-1",
      upload_purpose: "chat_attachment",
      file_name: "Flare.pdf",
    });
  });

  it("a file over the 2 GB ceiling is reported as a size refusal from the real upload guard", async () => {
    const huge = new File(["a"], "screen-recording.mov", { type: "video/quicktime" });
    Object.defineProperty(huge, "size", { value: MAX_UPLOAD_BYTES + 1 });
    // The default uploader is the real one: the guard refuses before any request is made.
    await expect(
      uploadPromptAttachmentDraft(
        "project-1",
        { id: "huge", file: huge, previewUrl: null },
        undefined,
        undefined,
        "chat_attachment",
        "task-9",
      ),
    ).rejects.toThrow("is too large");

    const [event, ...rest] = await events();
    expect(rest).toHaveLength(0);
    expect(event?.level).toBe("warning");
    expect(event?.tags).toMatchObject({
      upload_stage: "client_check",
      upload_reason: "file_too_large",
      upload_outcome: "refused",
      file_name: "screen-recording.mov",
      file_size_bytes: String(MAX_UPLOAD_BYTES + 1),
    });
    expect(event?.tags).not.toHaveProperty("http_status");
  });

  it("a chunk the worker refuses for a checksum mismatch is filed as a fault, not a file refusal", async () => {
    const originalFetch = globalThis.fetch;
    const originalXhr = globalThis.XMLHttpRequest;
    class ChecksumRefusingXhr {
      upload = {};
      status = 422;
      responseText = '{"error":"chunk_checksum_mismatch"}';
      onload: (() => void) | null = null;
      onabort = null;
      onerror = null;
      open() {}
      setRequestHeader() {}
      getResponseHeader() {
        return null;
      }
      abort() {}
      send() {
        this.onload?.();
      }
    }
    const originalStorage = (globalThis as { localStorage?: Storage }).localStorage;
    // The API client reads the session token before every request.
    (globalThis as { localStorage?: Storage }).localStorage = { getItem: () => "token" } as unknown as Storage;
    globalThis.XMLHttpRequest = ChecksumRefusingXhr as unknown as typeof XMLHttpRequest;
    globalThis.fetch = (async (url: string) =>
      String(url).endsWith("upload-init")
        ? Response.json({
            file_id: "f1",
            upload: { chunk_bytes: 4, next_index: 0, next_offset: 0, state: "uploading" },
          })
        : Response.json({
            state: "uploading",
            acknowledged_bytes: 0,
            next_index: 0,
            next_offset: 0,
            retryable: false,
          })) as unknown as typeof fetch;
    try {
      // The default uploader is the real one, so the composer reports with the step it traced.
      await expect(
        uploadPromptAttachmentDraft(
          "project-1",
          { id: "checksum", file: new File(["abcd"], "notes.txt", { type: "text/plain" }), previewUrl: null },
          undefined,
          undefined,
          "chat_attachment",
          "task-9",
        ),
      ).rejects.toThrow();
    } finally {
      globalThis.fetch = originalFetch;
      if (originalXhr) globalThis.XMLHttpRequest = originalXhr;
      (globalThis as { localStorage?: Storage }).localStorage = originalStorage;
    }

    const [event, ...rest] = await events();
    expect(rest).toHaveLength(0);
    expect(event?.level).toBe("error");
    expect(event?.tags).toMatchObject({
      upload_stage: "chunk_put",
      upload_reason: "chunk_checksum_mismatch",
      upload_outcome: "failed",
      file_id: "f1",
    });
  });

  it("does not report an upload the composer cancelled", async () => {
    const controller = new AbortController();
    const cancelled = async () => {
      controller.abort();
      throw new DOMException("cancelled", "AbortError");
    };
    await expect(
      uploadPromptAttachmentDraft("project-1", { id: "d2", file, previewUrl: null }, cancelled, controller.signal),
    ).rejects.toThrow();
    expect(await events()).toHaveLength(0);
  });

  it("a direct-message file names no project and no agent task", async () => {
    const fail = async () => {
      throw new ApiError({ status: 0, body: "network" });
    };
    await expect(
      uploadPromptAttachmentDraft("dm-1", { id: "d3", file, previewUrl: null }, fail, undefined, "private_chat_file"),
    ).rejects.toThrow();
    const [event] = await events();
    expect(event?.level).toBe("error");
    expect(event?.tags).toMatchObject({ upload_purpose: "private_chat_file", upload_reason: "network" });
    expect(event?.tags).not.toHaveProperty("project_id");
    expect(event?.tags).not.toHaveProperty("task_kind");
  });

  it("files picked with no project selected are refused before anything is sent, once per file", async () => {
    reportAttachmentsWithoutProject([file], null);
    // The same files again at send time are not a second refusal.
    reportAttachmentsWithoutProject([file], null);
    const reported = await events();
    expect(reported).toHaveLength(1);
    expect(reported[0]?.tags).toMatchObject({ upload_stage: "client_check", upload_reason: "no_project_selected" });
  });

  it("one rejection seen by the background upload and by a send that waited on it is reported once", async () => {
    const shared = new ApiError({ status: 500, body: null });
    const fail = async () => {
      throw shared;
    };
    for (const id of ["d4", "d4"]) {
      await uploadPromptAttachmentDraft("project-1", { id, file, previewUrl: null }, fail).catch(() => undefined);
    }
    expect(await events()).toHaveLength(1);
  });
});
