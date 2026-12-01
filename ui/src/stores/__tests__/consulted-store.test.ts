/**
 * consulted-store — pure-state tests (T3.3). Validates the dispatch-side
 * integration: tool events ingested via `ingestToolEvent` correctly add
 * to the per-runId set, and unrelated events are no-ops.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { ConsultedToolEvent } from "../../lib/extract-consulted-files";
import { useConsultedStore } from "../consulted-store";

const RUN_ID = "11111111-1111-1111-1111-111111111111";

afterEach(() => {
  useConsultedStore.setState({ byRunId: {} });
});

function call(name: string, input: Record<string, unknown>): ConsultedToolEvent {
  return { type: "tool", payload: { action: "call", name, input } };
}

describe("consulted-store ingest", () => {
  test("adds file_ids from a project_files.* call", () => {
    useConsultedStore.getState().ingestToolEvent(RUN_ID, call("project_files.read_file", { file_id: "f1" }));
    expect(useConsultedStore.getState().getFileIds(RUN_ID)).toEqual(["f1"]);
  });

  test("merges across calls + dedups", () => {
    useConsultedStore.getState().ingestToolEvent(RUN_ID, call("project_files.read_file", { file_id: "f1" }));
    useConsultedStore
      .getState()
      .ingestToolEvent(RUN_ID, call("mcp__project_files__read_multiple", { file_ids: ["f1", "f2"] }));
    expect(useConsultedStore.getState().getFileIds(RUN_ID)).toEqual(["f1", "f2"]);
  });

  test("no-op for unrelated tool", () => {
    useConsultedStore.getState().ingestToolEvent(RUN_ID, call("generate_image", { prompt: "x" }));
    expect(useConsultedStore.getState().getFileIds(RUN_ID)).toEqual([]);
  });

  test("no-op for tool result events", () => {
    useConsultedStore.getState().ingestToolEvent(RUN_ID, {
      type: "tool",
      payload: { action: "result", name: "project_files.read_file", input: { file_id: "f1" } },
    });
    expect(useConsultedStore.getState().getFileIds(RUN_ID)).toEqual([]);
  });

  test("forgetRun frees the entry", () => {
    useConsultedStore.getState().ingestToolEvent(RUN_ID, call("project_files.read_file", { file_id: "f1" }));
    useConsultedStore.getState().forgetRun(RUN_ID);
    expect(useConsultedStore.getState().getFileIds(RUN_ID)).toEqual([]);
  });

  test("addFileIds is idempotent (set semantics)", () => {
    useConsultedStore.getState().addFileIds(RUN_ID, ["f1", "f2"]);
    useConsultedStore.getState().addFileIds(RUN_ID, ["f1", "f3"]);
    expect(useConsultedStore.getState().getFileIds(RUN_ID)).toEqual(["f1", "f2", "f3"]);
  });
});
