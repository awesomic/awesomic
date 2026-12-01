import { describe, expect, test } from "bun:test";
import { ApiError } from "../../api/client";
import {
  describeProjectFilesError,
  normalizeUploadTransportError,
  SourceReadError,
  UPLOAD_TOO_LARGE_MESSAGE,
  UploadTooLargeError,
} from "../project-files-errors";

const apiError = (status: number, body: unknown) => new ApiError({ status, body });

describe("SourceReadError", () => {
  test("keeps the HTTP status off the sentence the toast prints", () => {
    const err = new SourceReadError(500);
    expect(err.message).toBe("Couldn't read source file");
    expect(err.status).toBe(500);
    // Toast reads "Couldn't copy file: Couldn't read source file" — no bare "(500)".
    expect(describeProjectFilesError(err)).toBe("Couldn't read source file");
  });
});

describe("describeProjectFilesError", () => {
  test("shared workspace mode explains that files are edited in chat", () => {
    const message = describeProjectFilesError(
      apiError(409, {
        error: "WorkerError",
        code: "PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE",
        message: "Files and folders are read-only while shared workspace mode is enabled",
      }),
    );
    expect(message).toBe(
      "this project's files are managed in chat — an admin can switch the Files page to editable in project settings",
    );
  });

  test("a NOT_FOUND body does not print the backend's own operator sentence", () => {
    // Real shape from a canvas-layout PATCH: the message reads
    // "project not found: not_found", which used to reach the toast verbatim.
    const message = describeProjectFilesError(
      apiError(404, { error: "NotFoundError", code: "NOT_FOUND", message: "project not found: not_found" }),
    );
    expect(message).toBe("it is no longer on the server — reload the page and try again");
  });

  test("the executing-turn refusal names the wait, not the state machine", () => {
    const message = describeProjectFilesError(
      apiError(409, {
        error: "ProjectWorkspaceRolloutConflictError",
        code: "PROJECT_WORKSPACE_ROLLOUT_NOT_DRAINED",
        message: "Project still has in-flight agent sessions",
      }),
    );
    expect(message).toBe("a chat in this project is mid-answer — wait for it to finish and try again");
  });

  test("a migration in flight asks the user to retry", () => {
    const message = describeProjectFilesError(
      apiError(409, { code: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED", message: "rollout is quiescing" }),
    );
    expect(message).toBe("the project is being migrated right now — try again in a moment");
  });

  test("a half-applied lifecycle commit tells the user to reload", () => {
    const message = describeProjectFilesError(
      apiError(500, { code: "WORKSPACE_LIFECYCLE_PARTIAL_STATE", message: "commit outcome could not be reconciled" }),
    );
    expect(message).toBe("the change was only half applied — reload the page to see the real state");
  });

  test("every restore conflict reason gets its own sentence", () => {
    const reasons = [
      "active_name_collision",
      "existing_workspace_path",
      "expired_tombstone",
      "parent_folder_deleted",
      "stale_tombstone",
    ];
    const messages = reasons.map((reason) =>
      describeProjectFilesError(apiError(409, { code: "FILE_RESTORE_CONFLICT", reason })),
    );
    expect(new Set(messages).size).toBe(reasons.length);
    expect(messages[0]).toBe("another file already uses that name here");
    expect(messages[3]).toBe("the folder it lived in was deleted too");
  });

  test("an unknown restore reason still explains the conflict", () => {
    const message = describeProjectFilesError(
      apiError(409, { code: "FILE_RESTORE_CONFLICT", reason: "something_new" }),
    );
    expect(message).toBe("something already took its place since it was deleted");
  });

  test("the text editor's version conflict is matched on shape, not on a code", () => {
    const message = describeProjectFilesError(apiError(409, { error: "conflict", current_version_id: "v-2" }));
    expect(message).toBe("the file changed somewhere else — reload it before saving again");
  });

  test("an unmapped code falls through to the backend message", () => {
    const message = describeProjectFilesError(
      apiError(400, { code: "VALIDATION_ERROR", message: "name must be 1-255 characters" }),
    );
    expect(message).toBe("name must be 1-255 characters");
  });

  test("a prototype key never renders a native function into a toast", () => {
    // Falls through to ApiError's own message instead of `function Object() { … }`.
    expect(describeProjectFilesError(apiError(409, { code: "constructor" }))).toBe("API error 409");
    expect(describeProjectFilesError(apiError(409, { code: "toString", message: "real text" }))).toBe("real text");
    expect(describeProjectFilesError(apiError(409, { code: "FILE_RESTORE_CONFLICT", reason: "toString" }))).toBe(
      "something already took its place since it was deleted",
    );
  });

  test("the read-only sentence names the way out, not just the state", () => {
    const message = describeProjectFilesError(
      apiError(409, { code: "PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE", message: "operator text" }),
    );
    expect(message).toContain("an admin can switch");
    expect(message).not.toBe("operator text");
  });

  test("the admin flag control's refusals each get their own sentence", () => {
    const codes = [
      "FORBIDDEN",
      "PROJECT_WORKSPACE_ROLLOUT_NOT_APPLIED",
      "PROJECT_WORKSPACE_ROLLOUT_OPERATION_ACTIVE",
      "PROJECT_WORKSPACE_ROLLOUT_PLAN_BLOCKED",
      "PROJECT_WORKSPACE_ROLLOUT_CONFLICT",
    ];
    const messages = codes.map((code) =>
      describeProjectFilesError(apiError(code === "FORBIDDEN" ? 403 : 409, { code, message: "operator text" })),
    );
    expect(new Set(messages).size).toBe(codes.length);
    expect(messages.every((message) => message !== "operator text")).toBe(true);
    expect(messages[0]).toBe("this needs platform admin access");
  });

  test("a plain network failure keeps its own message", () => {
    expect(describeProjectFilesError(new Error("Failed to fetch"))).toBe("Failed to fetch");
  });

  test("a thrown non-error never renders as an empty toast", () => {
    expect(describeProjectFilesError(undefined)).toBe("unknown");
    expect(describeProjectFilesError("boom")).toBe("unknown");
  });
});

describe("over-limit upload refusal", () => {
  // Cloudflare refuses a body over 100 MiB with an HTML 413, so there is no
  // code or error field to key off and ApiError's own text is "API error 413".
  const edge413 = () => apiError(413, "<html><title>413 Request Entity Too Large</title></html>");

  test("an upload path turns the edge proxy's HTML 413 into readable text", () => {
    expect(edge413().message).toBe("API error 413");
    expect(normalizeUploadTransportError(edge413())).toBeInstanceOf(UploadTooLargeError);
    expect((normalizeUploadTransportError(edge413()) as Error).message).toBe(UPLOAD_TOO_LARGE_MESSAGE);
  });

  test("the worker's own JSON size refusal reads the same to the user", () => {
    expect(
      normalizeUploadTransportError(apiError(413, { error: "payload_too_large", max_bytes: 1024 })),
    ).toBeInstanceOf(UploadTooLargeError);
  });

  test("a rename or delete never claims an upload was too large", () => {
    // The generic describer has ~28 consumers, almost all small JSON mutations
    // (rename, move, delete, folder ops). Telling someone renaming a file that
    // "uploads over 100 MiB cannot complete" would be nonsense, so the
    // over-limit copy is opt-in per call site.
    expect(describeProjectFilesError(edge413())).not.toBe(UPLOAD_TOO_LARGE_MESSAGE);
    expect(describeProjectFilesError(edge413())).not.toContain("100 MiB");
  });

  test("every other upload failure keeps its normal description", () => {
    const other = apiError(415, { error: "unsupported_media_type" });
    expect(normalizeUploadTransportError(other)).toBe(other);
    const boom = new Error("boom");
    expect(normalizeUploadTransportError(boom)).toBe(boom);
    // An unrecognised error keeps its own message through the describer.
    expect(describeProjectFilesError(new UploadTooLargeError())).toBe(UPLOAD_TOO_LARGE_MESSAGE);
  });

  test("the copy states the measured limit and an action, without asserting the file's real size", () => {
    // A file the user saw as 6.6 MB was declared to the server as 153 MB; that
    // discrepancy is unexplained, so the copy describes the request only.
    expect(UPLOAD_TOO_LARGE_MESSAGE).toContain("100 MiB");
    expect(UPLOAD_TOO_LARGE_MESSAGE).toContain("compressing");
    expect(UPLOAD_TOO_LARGE_MESSAGE).not.toMatch(/your file is|the file is \d/i);
  });
});
