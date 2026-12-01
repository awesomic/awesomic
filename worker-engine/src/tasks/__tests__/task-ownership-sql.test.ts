import { describe, expect, test } from "bun:test";
import { taskOwnedBySql } from "../task-ownership-sql.ts";

describe("taskOwnedBySql", () => {
  test("a task is the viewer's when they created it or it is assigned to them", () => {
    expect(taskOwnedBySql("t", "$1")).toBe("(t.created_by = $1 OR t.assigned_to = $1)");
  });
});
