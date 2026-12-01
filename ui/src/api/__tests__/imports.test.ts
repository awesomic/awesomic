/**
 * Imports API request-builder tests.
 *
 * The shared request() transport is exercised in client.test.ts; this file
 * keeps test-suite isolation by exercising only the path/body builders so
 * full-suite runs never race on globalThis.fetch.
 */

import { describe, expect, it } from "bun:test";
import { buildCreateImportRequest, buildListImportsPath } from "../imports";

describe("buildListImportsPath", () => {
  it("encodes task_id via URLSearchParams (no raw interpolation)", () => {
    expect(buildListImportsPath("task-id-with-special&chars")).toBe("/imports?task_id=task-id-with-special%26chars");
  });

  it("uses snake_case key on the wire (boundary leak guard)", () => {
    const path = buildListImportsPath("11111111-2222-3333-4444-555555555555");
    expect(path).toContain("task_id=");
    expect(path).not.toContain("taskId=");
  });
});

describe("buildCreateImportRequest", () => {
  it("uses /imports endpoint and preserves the camelCase body for request()", () => {
    expect(
      buildCreateImportRequest({
        taskId: "11111111-2222-3333-4444-555555555555",
        type: "project",
        label: "Acme",
        payload: { projectId: "aaaa1111-bbbb-cccc-dddd-eeee22223333" },
      }),
    ).toEqual({
      path: "/imports",
      body: {
        taskId: "11111111-2222-3333-4444-555555555555",
        type: "project",
        label: "Acme",
        payload: { projectId: "aaaa1111-bbbb-cccc-dddd-eeee22223333" },
      },
    });
  });

  it("preserves sizeBytes when provided", () => {
    const req = buildCreateImportRequest({
      taskId: "11111111-2222-3333-4444-555555555555",
      type: "file_folder",
      label: "src",
      payload: { files: [{ path: "src/index.ts", size: 42 }] },
      sizeBytes: 42,
    });
    expect((req.body as { sizeBytes: number }).sizeBytes).toBe(42);
  });
});
