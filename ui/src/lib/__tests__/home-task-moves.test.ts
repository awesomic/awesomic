import { describe, expect, test } from "bun:test";
import type { HomeResponse, HomeTask } from "@/api/home";
import { BILLING_HOLD_CONFLICT_MESSAGE } from "@/api/schemas";
import { cardDropOutcome } from "../home-card-drag";
import {
  agentMoveOptions,
  boardMoveOptionsFor,
  homeMoveAction,
  moveMenuEntries,
  moveOptionsBatches,
  movesThroughWorker,
  moveTaskToColumn,
  removeTaskFromColumns,
} from "../home-task-moves";

function task(id: string, column: HomeTask["column"], source: HomeTask["source"] = "human"): HomeTask {
  return {
    id,
    title: id,
    projectId: null,
    projectName: null,
    source,
    column,
    sourceStatus: "In progress",
    attentionReason: null,
    needsYou: false,
    lastActivityAt: "2026-10-05T12:00:00.000Z",
    excerpt: "",
    unread: false,
    participants: [],
    children: [],
  };
}

function board(onHold: HomeTask[], active: HomeTask[], done: HomeTask[] = []): HomeResponse["columns"] {
  const page = (items: HomeTask[]) => ({ items, total: items.length, nextCursor: null });
  return { onHold: page(onHold), active: page(active), done: page(done) };
}

describe("moveOptionsBatches", () => {
  test("asks once for the board's Marketplace tasks, again only when one changes column, in requests of 100", () => {
    const first = board([task("b", "on_hold")], [task("a", "active"), task("agent_1", "active", "agent")]);
    const reordered = board([task("b", "on_hold")], [task("agent_1", "active", "agent"), task("a", "active")]);
    const moved = board([task("a", "on_hold"), task("b", "on_hold")], []);
    expect(moveOptionsBatches(first).batches).toEqual([["a", "b"]]);
    expect(moveOptionsBatches(reordered).key).toBe(moveOptionsBatches(first).key);
    expect(moveOptionsBatches(moved).key).not.toBe(moveOptionsBatches(first).key);

    const many = board(
      Array.from({ length: 150 }, (_, index) => task(`t${String(index).padStart(3, "0")}`, "on_hold")),
      [],
    );
    expect(moveOptionsBatches(many).batches.map((batch) => batch.length)).toEqual([100, 50]);
  });
});

describe("a teammate card (a task a person assigned)", () => {
  const teammate = (id: string): HomeTask => ({
    ...task(id, "active"),
    participants: [{ kind: "teammate", id: "olivia", name: "Olivia Owner", avatarUrl: null, state: "assigned_by" }],
  });

  test("never asks the Marketplace: it is Studio's own task and moves through the worker like an AI card", () => {
    const columns = board([], [task("talent", "active"), teammate("assigned")]);
    expect(moveOptionsBatches(columns).batches).toEqual([["talent"]]);
    expect(movesThroughWorker(teammate("assigned"))).toBe(true);
    expect(boardMoveOptionsFor(columns).assigned).toEqual(agentMoveOptions(teammate("assigned")));
    expect(boardMoveOptionsFor(columns).talent).toBeUndefined();
  });
});

describe("moveTaskToColumn", () => {
  test("shows the task in the new column at once, and the same call puts it back after a refusal", () => {
    const before = board([], [task("a", "active")]);
    const moved = moveTaskToColumn(before, "a", "on_hold");
    expect(moved.onHold.items.map((item) => [item.id, item.column])).toEqual([["a", "on_hold"]]);
    expect(moved.active.items).toEqual([]);
    const back = moveTaskToColumn(moved, "a", "active");
    expect(back.active.items.map((item) => [item.id, item.column])).toEqual([["a", "active"]]);
    expect(back.onHold.items).toEqual([]);
  });
});

describe("removeTaskFromColumns", () => {
  test("an archived card leaves its column and the count drops; an unknown id changes nothing", () => {
    const before = board([task("h", "on_hold")], [task("a", "active"), task("b", "active")]);
    const after = removeTaskFromColumns(before, "a");
    expect(after.active.items.map((item) => item.id)).toEqual(["b"]);
    expect(after.active.total).toBe(1);
    expect(after.onHold).toBe(before.onHold);
    expect(removeTaskFromColumns(before, "missing")).toBe(before);
  });
});

describe("homeMoveAction", () => {
  // A drop on Done opens the rating dialog instead of moving; every other refusal is shown as sent.
  test("opens the finish flow only for finish_flow_required, moves when allowed, and shows other refusals", () => {
    const finish = {
      allowed: false,
      reasonCode: "finish_flow_required",
      reason: "Finish the task by rating the talent.",
    };
    expect(homeMoveAction(finish)).toBe("finish");
    expect(homeMoveAction({ allowed: false, reasonCode: "no_slot", reason: "No task slot is available." })).toEqual({
      refused: "No task slot is available.",
    });
    expect(homeMoveAction({ allowed: true, reasonCode: null })).toBe("move");
    expect(homeMoveAction({ allowed: true, reasonCode: "already_there" })).toBe("none");
    expect(homeMoveAction(null)).toBe("none");
  });
});

describe("moveMenuEntries", () => {
  // The card's "Move to…": its own column is not offered, an allowed column moves, Done opens the
  // rating dialog (not blocked, the Marketplace's sentence shown as a hint), and a refusal stays
  // listed as blocked with its sentence.
  test("offers the other columns: allowed, finish flow, or blocked with the Marketplace's reason", () => {
    expect(
      moveMenuEntries({
        on_hold: { allowed: false, reasonCode: "no_slot", reason: "No task slot is available." },
        active: { allowed: true, reasonCode: "already_there" },
        done: { allowed: false, reasonCode: "finish_flow_required", reason: "Finish the task by rating the talent." },
      }),
    ).toEqual([
      { column: "on_hold", blocked: true, reason: "No task slot is available." },
      { column: "done", blocked: false, reason: "Finish the task by rating the talent." },
    ]);
  });
});

describe("an AI card's own answers", () => {
  // An AI card is dragged and offered a "Move to…" through the same per-card record a Marketplace
  // task uses, so it has to answer in that vocabulary: its own column reads as `already_there`,
  // which is what leaves it out of the menu and refuses it the landing slot.
  test("offers every column but the one it is in, all of them allowed", () => {
    expect(moveMenuEntries(agentMoveOptions(task("a1", "active", "agent")))).toEqual([
      { column: "on_hold", blocked: false, reason: null },
      { column: "done", blocked: false, reason: null },
    ]);
  });

  test("Done is a plain move, not a finish flow: there is nobody to rate on an AI task", () => {
    const options = agentMoveOptions(task("a1", "active", "agent"));

    expect(homeMoveAction(options.done)).toBe("move");
  });

  test("its own column is the one that reads as already there", () => {
    const options = agentMoveOptions(task("a1", "done", "agent"));

    expect(homeMoveAction(options.done)).toBe("none");
  });
});

describe("boardMoveOptionsFor", () => {
  // The board's AI cards answered, from the columns it already has. A Marketplace task is left out
  // on purpose: the Marketplace answers for it, and nothing here may shadow that answer.
  test("answers for the AI cards on the board and leaves a Marketplace task to its own answers", () => {
    const columns = board([task("a1", "on_hold", "agent")], [task("h1", "active")]);

    expect(Object.keys(boardMoveOptionsFor(columns))).toEqual(["a1"]);
    expect(boardMoveOptionsFor(columns).a1).toEqual(agentMoveOptions(task("a1", "on_hold", "agent")));
  });

  test("answers for a card in whichever column it is in, so a move needs no refetch", () => {
    const columns = board([], [task("a1", "active", "agent")], [task("a2", "done", "agent")]);
    const options = boardMoveOptionsFor(columns);

    expect(homeMoveAction(options.a1?.active)).toBe("none");
    expect(homeMoveAction(options.a2?.done)).toBe("none");
  });
});

describe("a Talent brief waiting for a plan", () => {
  // It has no Marketplace task yet, so the Marketplace has no answer for it; the board answers
  // instead, and the drop says why the card stays where it is rather than doing nothing at all.
  test("a drop on Active is refused with the hold's sentence, a drop on On hold does nothing", () => {
    const held = { ...task("h1", "on_hold"), hold: { reason: "billing" as const, createdBy: "u1" } };
    const options = boardMoveOptionsFor(board([held], []));

    expect(cardDropOutcome("on_hold", "active", options.h1?.active)).toBe("refuse");
    expect(homeMoveAction(options.h1?.active)).toEqual({ refused: BILLING_HOLD_CONFLICT_MESSAGE });
    expect(cardDropOutcome("on_hold", "on_hold", options.h1?.on_hold)).toBe("return");
  });
});

describe("an AI task waiting for a plan", () => {
  // Its owner has no plan, so the worker's plan guard refuses every move before the task is read.
  // The board answers instead, with the same sentence as a held Talent brief, and sends nothing.
  test("a drop on Active or Done is refused with the hold's sentence and no request; on On hold it does nothing", () => {
    const held = { ...task("a1", "on_hold", "agent"), hold: { reason: "billing" as const, createdBy: "u1" } };
    const options = boardMoveOptionsFor(board([held], []));

    expect(movesThroughWorker(held)).toBe(false);
    expect(movesThroughWorker(task("a2", "on_hold", "agent"))).toBe(true);
    for (const column of ["active", "done"] as const) {
      expect(cardDropOutcome("on_hold", column, options.a1?.[column])).toBe("refuse");
      expect(homeMoveAction(options.a1?.[column])).toEqual({ refused: BILLING_HOLD_CONFLICT_MESSAGE });
    }
    expect(cardDropOutcome("on_hold", "on_hold", options.a1?.on_hold)).toBe("return");
    expect(homeMoveAction(options.a1?.on_hold)).toBe("none");
  });
});
