/**
 * Logic-only tests for useProjectEvents — render-level EventSource
 * behaviour needs a DOM, so we exercise the pure helpers exported for
 * this purpose.
 */

import { describe, expect, it } from "bun:test";

import {
  buildProjectEventsUrl,
  nextBackoffMs,
  PROJECT_FILE_READY_MAX_PATH_LENGTH,
  PROJECT_FILE_READY_MAX_PATHS,
  parseProjectFileReadyEvent,
} from "../useProjectEvents";

describe("buildProjectEventsUrl", () => {
  it("composes the project-scoped SSE path", () => {
    expect(buildProjectEventsUrl("p-123", "/api", null)).toBe("/api/projects/p-123/events");
  });

  it("respects an absolute API base", () => {
    expect(buildProjectEventsUrl("p-456", "https://studio.example.com/api", null)).toBe(
      "https://studio.example.com/api/projects/p-456/events",
    );
  });

  it("appends ?access_token= when a session token is provided", () => {
    // EventSource cannot set Authorization headers, so the SSE route reads
    // the token from the query string fallback in extractBearerToken.
    expect(buildProjectEventsUrl("p-789", "/api", "tok abc/=&")).toBe(
      "/api/projects/p-789/events?access_token=tok%20abc%2F%3D%26",
    );
  });

  it("omits the query param when token is null", () => {
    expect(buildProjectEventsUrl("p-789", "/api", null)).toBe("/api/projects/p-789/events");
  });
});

describe("nextBackoffMs", () => {
  it("doubles the current delay", () => {
    expect(nextBackoffMs(1000)).toBe(2000);
    expect(nextBackoffMs(2000)).toBe(4000);
  });

  it("clamps at the supplied max", () => {
    expect(nextBackoffMs(8000, 10000)).toBe(10000);
    expect(nextBackoffMs(20000, 10000)).toBe(10000);
  });

  it("uses the 15s default ceiling when no max passed", () => {
    expect(nextBackoffMs(8000)).toBe(15000);
    expect(nextBackoffMs(15000)).toBe(15000);
  });
});

describe("parseProjectFileReadyEvent", () => {
  const valid = {
    type: "project_file_ready",
    payload: {
      task_id: "22222222-2222-4222-8222-222222222222",
      session_id: "11111111-1111-4111-8111-111111111111",
      paths: ["design.md", "docs/brief.md"],
    },
    ts: "2026-07-27T00:00:00.000Z",
  };

  it("parses the exact bounded wire event and coalesces duplicate paths", () => {
    expect(
      parseProjectFileReadyEvent({
        ...valid,
        payload: { ...valid.payload, paths: ["design.md", "design.md", "docs/brief.md"] },
      }),
    ).toEqual({
      taskId: valid.payload.task_id,
      sessionId: valid.payload.session_id,
      paths: ["design.md", "docs/brief.md"],
    });
  });

  it("rejects another event type or extra payload fields", () => {
    expect(parseProjectFileReadyEvent({ ...valid, type: "comment" })).toBeNull();
    expect(parseProjectFileReadyEvent({ ...valid, payload: { ...valid.payload, file_id: "leak" } })).toBeNull();
  });

  it("rejects malformed task and session UUIDs", () => {
    expect(parseProjectFileReadyEvent({ ...valid, payload: { ...valid.payload, task_id: "task-1" } })).toBeNull();
    expect(parseProjectFileReadyEvent({ ...valid, payload: { ...valid.payload, session_id: "session-1" } })).toBeNull();
  });

  it("rejects empty, escaped, absolute, and non-normalized paths", () => {
    for (const path of ["", "../design.md", "docs/../design.md", "./design.md", "/design.md", "a//b.md"]) {
      expect(parseProjectFileReadyEvent({ ...valid, payload: { ...valid.payload, paths: [path] } })).toBeNull();
    }
  });

  it("accepts a literal percent in an already-decoded workspace path", () => {
    expect(
      parseProjectFileReadyEvent({
        ...valid,
        payload: { ...valid.payload, paths: ["growth%plan.md"] },
      }),
    ).toEqual({
      taskId: valid.payload.task_id,
      sessionId: valid.payload.session_id,
      paths: ["growth%plan.md"],
    });
  });

  it("rejects overlong paths and oversized path arrays", () => {
    expect(
      parseProjectFileReadyEvent({
        ...valid,
        payload: { ...valid.payload, paths: ["x".repeat(PROJECT_FILE_READY_MAX_PATH_LENGTH + 1)] },
      }),
    ).toBeNull();
    expect(
      parseProjectFileReadyEvent({
        ...valid,
        payload: {
          ...valid.payload,
          paths: Array.from({ length: PROJECT_FILE_READY_MAX_PATHS + 1 }, (_, index) => `file-${index}.md`),
        },
      }),
    ).toBeNull();
  });
});
