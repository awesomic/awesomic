import { describe, expect, test } from "bun:test";
import { appendPreviewVersion, buildAgentSessionFileUrl } from "../agent-session-file-url";

describe("buildAgentSessionFileUrl", () => {
  test("encodes session ids and nested file paths for the v2 workspace file route", () => {
    expect(buildAgentSessionFileUrl("session/one", "pages/Home Page/index.html")).toBe(
      "/api/agent/sessions/session%2Fone/files/pages/Home%20Page/index.html",
    );
  });

  test("ignores empty path segments", () => {
    expect(buildAgentSessionFileUrl("session-1", "/index.html")).toBe("/api/agent/sessions/session-1/files/index.html");
  });
});

describe("appendPreviewVersion", () => {
  test("adds an encoded cache-busting version parameter", () => {
    expect(appendPreviewVersion("/api/agent/sessions/session-1/files/index.html", "2026-05-27T10:00:00.000Z")).toBe(
      "/api/agent/sessions/session-1/files/index.html?v=2026-05-27T10%3A00%3A00.000Z",
    );
  });

  test("preserves existing query parameters", () => {
    expect(appendPreviewVersion("/api/artifacts/run/ui_design/index.html?mode=preview", "activity/2")).toBe(
      "/api/artifacts/run/ui_design/index.html?mode=preview&v=activity%2F2",
    );
  });

  test("leaves the URL alone without a version", () => {
    expect(appendPreviewVersion("/api/artifacts/run/ui_design/index.html", " ")).toBe(
      "/api/artifacts/run/ui_design/index.html",
    );
  });
});
