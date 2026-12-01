/**
 * Pure-helper tests for the files-consulted signature chip (T3.3).
 * Covers: tool-name shape variants, single + multi id field aliases,
 * cross-event dedup, and ignore non-tool / non-call events.
 */

import { describe, expect, test } from "bun:test";
import {
  type ConsultedToolEvent,
  extractConsultedFileIds,
  extractConsultedFileIdsFromInput,
  isProjectFilesTool,
} from "../extract-consulted-files";

describe("isProjectFilesTool", () => {
  test("accepts the three tool-name shapes", () => {
    expect(isProjectFilesTool("project_files.read_file")).toBe(true);
    expect(isProjectFilesTool("mcp__project_files__read_file")).toBe(true);
    expect(isProjectFilesTool("project_files")).toBe(true);
  });

  test("rejects unrelated tool names", () => {
    expect(isProjectFilesTool("generate_image")).toBe(false);
    expect(isProjectFilesTool("project_files_other")).toBe(false);
    expect(isProjectFilesTool(undefined)).toBe(false);
    expect(isProjectFilesTool("")).toBe(false);
  });
});

describe("extractConsultedFileIdsFromInput", () => {
  test("single file_id field", () => {
    expect(extractConsultedFileIdsFromInput({ file_id: "f1" })).toEqual(["f1"]);
  });

  test("single fileId field (camelized SSE payload)", () => {
    expect(extractConsultedFileIdsFromInput({ fileId: "f1" })).toEqual(["f1"]);
  });

  test("file_ids array field", () => {
    expect(extractConsultedFileIdsFromInput({ file_ids: ["f1", "f2"] })).toEqual(["f1", "f2"]);
  });

  test("fileIds array field (camelized SSE payload)", () => {
    expect(extractConsultedFileIdsFromInput({ fileIds: ["f1", "f2"] })).toEqual(["f1", "f2"]);
  });

  test("ids alias for listing-style calls", () => {
    expect(extractConsultedFileIdsFromInput({ ids: ["f1"] })).toEqual(["f1"]);
  });

  test("merges multiple field aliases without duplicates", () => {
    expect(
      extractConsultedFileIdsFromInput({
        file_id: "f1",
        fileId: "f1",
        file_ids: ["f1", "f2"],
        fileIds: ["f2"],
        ids: ["f3"],
      }),
    ).toEqual(["f1", "f2", "f3"]);
  });

  test("rejects non-string entries", () => {
    expect(extractConsultedFileIdsFromInput({ file_ids: ["f1", 42, null, "f2"] })).toEqual(["f1", "f2"]);
  });

  test("missing input returns empty", () => {
    expect(extractConsultedFileIdsFromInput(undefined)).toEqual([]);
  });
});

describe("extractConsultedFileIds — event filtering", () => {
  function call(name: string, input: Record<string, unknown>): ConsultedToolEvent {
    return { type: "tool", payload: { action: "call", name, input } };
  }

  test("aggregates across calls + dedups", () => {
    const events: ConsultedToolEvent[] = [
      call("project_files.read_file", { file_id: "f1" }),
      call("mcp__project_files__read_file", { file_id: "f2" }),
      call("project_files.read_multiple", { file_ids: ["f1", "f3"] }),
    ];
    expect(extractConsultedFileIds(events)).toEqual(["f1", "f2", "f3"]);
  });

  test("ignores tool result events (action !== 'call')", () => {
    expect(
      extractConsultedFileIds([
        { type: "tool", payload: { action: "result", name: "project_files.read_file", input: { file_id: "f1" } } },
      ]),
    ).toEqual([]);
  });

  test("ignores non-project_files tool calls", () => {
    expect(
      extractConsultedFileIds([{ type: "tool", payload: { action: "call", name: "generate_image", input: {} } }]),
    ).toEqual([]);
  });

  test("ignores non-tool events", () => {
    expect(
      extractConsultedFileIds([
        { type: "text", payload: { name: "project_files.read_file", action: "call", input: { file_id: "x" } } },
      ]),
    ).toEqual([]);
  });
});
