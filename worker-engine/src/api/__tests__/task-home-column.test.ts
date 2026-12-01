import { describe, expect, test } from "bun:test";
import { agentTaskColumn } from "@/marketplace/home-projection.ts";
import { columnStopsAgent, personTaskStatusForColumn } from "../task-home-column.ts";

const TASK_HOME_COLUMNS = ["on_hold", "active", "done"] as const;

describe("personTaskStatusForColumn", () => {
  test("On hold, Active and Done write on_hold, review and completed", () => {
    expect(personTaskStatusForColumn("on_hold")).toBe("on_hold");
    expect(personTaskStatusForColumn("active")).toBe("review");
    expect(personTaskStatusForColumn("done")).toBe("completed");
  });

  test("a person never writes running, the engine's in-flight marker", () => {
    for (const column of TASK_HOME_COLUMNS) expect(personTaskStatusForColumn(column)).not.toBe("running");
  });

  test("the board reads every written status back as the column the person chose", () => {
    for (const column of TASK_HOME_COLUMNS) expect(agentTaskColumn(personTaskStatusForColumn(column))).toBe(column);
  });
});

describe("columnStopsAgent", () => {
  test("On hold and Done stop a live turn; Active never starts or stops one", () => {
    expect(columnStopsAgent("on_hold")).toBe(true);
    expect(columnStopsAgent("done")).toBe(true);
    expect(columnStopsAgent("active")).toBe(false);
  });
});
