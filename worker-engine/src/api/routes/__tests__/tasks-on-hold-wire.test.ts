import { describe, expect, test } from "bun:test";
import { parseTaskListStatusFilter, validateUpdateBody } from "../tasks";

/**
 * The wire contract of `on_hold`. Nothing else pins it: the picklist in `ui/src/api/schemas.ts`
 * and this list are two independent allowlists, so dropping `on_hold` from either one would
 * leave every other test green while the app silently stopped understanding its own tasks.
 */
describe("on_hold over the wire", () => {
  test("a task list may filter by the parked status", () => {
    expect(parseTaskListStatusFilter("on_hold")).toEqual(["on_hold"]);
    expect(parseTaskListStatusFilter("running, on_hold ,draft")).toEqual(["running", "on_hold", "draft"]);
    expect(parseTaskListStatusFilter(null)).toBeUndefined();
  });

  test("an unknown status filter is still refused", () => {
    expect(() => parseTaskListStatusFilter("archived")).toThrow(/Invalid status filter/);
    expect(() => parseTaskListStatusFilter("running,archived")).toThrow(/"archived"/);
  });

  test("PATCH refuses the parked status: only the My Tasks move route writes it", () => {
    expect(() => validateUpdateBody({ status: "on_hold" })).toThrow(/status must be one of/);
  });

  test("PATCH still accepts the statuses a person may set directly", () => {
    for (const status of ["draft", "running", "review", "completed", "failed"] as const) {
      expect(validateUpdateBody({ status })).toEqual({ status });
    }
    expect(validateUpdateBody({ title: "  Renamed  " })).toEqual({ title: "Renamed" });
    expect(() => validateUpdateBody({})).toThrow(/At least one of title or status/);
  });
});
