import { describe, expect, test } from "bun:test";
import type { HomeResponse, HomeTask } from "../../api/home";
import {
  applyLoadMore,
  EMPTY_RAIL_COLUMNS,
  homeSourceParam,
  MY_TASKS_SOURCES,
  parseMyTasksRailPrefs,
  railColumnsFromHome,
  serializeMyTasksRailPrefs,
  toggleColumn,
} from "./my-tasks-rail-model";

function task(id: string, column: HomeTask["column"] = "active"): HomeTask {
  return {
    id,
    title: id,
    projectId: null,
    projectName: null,
    source: "agent",
    column,
    sourceStatus: "running",
    attentionReason: null,
    needsYou: false,
    lastActivityAt: "2026-11-09T10:00:00.000Z",
    excerpt: "",
    unread: false,
    participants: [],
    children: [],
    hold: null,
  };
}

const DEFAULT_PREFS = { open: false, source: "human" as const, openColumns: ["active" as const] };

const page = (ids: string[], nextCursor: string | null = null) => ({
  items: ids.map((id) => task(id)),
  nextCursor,
});

describe("homeSourceParam", () => {
  test("Human and Agent read their respective responsibilities", () => {
    expect(homeSourceParam("human")).toBe("human");
    expect(homeSourceParam("agent")).toBe("agent");
  });

  test("puts Human before Agent in the sidebar", () => {
    expect(MY_TASKS_SOURCES).toEqual([
      { value: "human", label: "Human" },
      { value: "agent", label: "Agent" },
    ]);
  });
});

describe("railColumnsFromHome", () => {
  test("maps the wire's onHold to on_hold and keeps each cursor", () => {
    const response: HomeResponse = {
      columns: {
        onHold: { items: [task("h", "on_hold")], total: 1, nextCursor: "20" },
        active: { items: [], total: 0, nextCursor: null },
        done: { items: [task("d", "done")], total: 1, nextCursor: null },
      },
    };
    const columns = railColumnsFromHome(response);
    expect(columns.on_hold.items.map((t) => t.id)).toEqual(["h"]);
    expect(columns.on_hold.nextCursor).toBe("20");
    expect(columns.on_hold.pages).toBe(1);
    expect(columns.done.items.map((t) => t.id)).toEqual(["d"]);
  });
});

describe("applyLoadMore", () => {
  test("appends the next page, takes its cursor and counts the page", () => {
    const current = { ...EMPTY_RAIL_COLUMNS, active: { ...page(["a", "b"], "2"), pages: 1 } };
    const next = applyLoadMore(current, "active", page(["c"], null));
    expect(next.active.items.map((t) => t.id)).toEqual(["a", "b", "c"]);
    expect(next.active.nextCursor).toBeNull();
    expect(next.active.pages).toBe(2);
  });

  test("a task already shown in any column is not added again", () => {
    const current = {
      ...EMPTY_RAIL_COLUMNS,
      active: { ...page(["a"], "1"), pages: 1 },
      done: { ...page(["m"]), pages: 1 },
    };
    const next = applyLoadMore(current, "active", page(["a", "m", "n"]));
    expect(next.active.items.map((t) => t.id)).toEqual(["a", "n"]);
    expect(next.done.items.map((t) => t.id)).toEqual(["m"]);
  });
});

describe("saved sidebar state", () => {
  test("nothing saved: closed, Human, Active open", () => {
    expect(parseMyTasksRailPrefs(null)).toEqual(DEFAULT_PREFS);
  });

  test("round-trips", () => {
    const prefs = { open: true, source: "human" as const, openColumns: ["on_hold" as const, "done" as const] };
    expect(parseMyTasksRailPrefs(serializeMyTasksRailPrefs(prefs))).toEqual(prefs);
  });

  test("unreadable or unknown values fall back field by field", () => {
    expect(parseMyTasksRailPrefs("{nope")).toEqual(DEFAULT_PREFS);
    expect(
      parseMyTasksRailPrefs(JSON.stringify({ open: "yes", source: "robots", openColumns: ["x", "done", "done"] })),
    ).toEqual({
      open: false,
      source: "human",
      openColumns: ["done"],
    });
  });

  test("toggleColumn opens and closes one column", () => {
    expect(toggleColumn(["active"], "done")).toEqual(["active", "done"]);
    expect(toggleColumn(["active", "done"], "active")).toEqual(["done"]);
  });
});
