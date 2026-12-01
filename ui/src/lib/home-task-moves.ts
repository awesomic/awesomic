import { HOME_COLUMNS, type HomeColumn, type HomeResponse, type HomeTask, homeColumnKey } from "@/api/home";
import { ALREADY_THERE, FINISH_FLOW_REQUIRED, type HumanMoveOption, type HumanMoveOptions } from "@/api/human-task";
import { BILLING_HOLD_CONFLICT_MESSAGE } from "@/api/schemas";

/**
 * A Human card the Marketplace holds: a Talent task. A task a person assigned to a teammate is a
 * Human card too, but it lives in Studio's own tasks table, so it never goes to the Marketplace for
 * its moves, its meta or its read mark; it moves like an AI task.
 */
export function isMarketplaceTask(task: Pick<HomeTask, "source" | "participants">): boolean {
  return task.source === "human" && task.participants[0]?.kind !== "teammate";
}

/** The move-options endpoint answers at most this many tasks per request. */
const MOVE_OPTIONS_BATCH_MAX = 100;

/**
 * What the board asks move options for: its Marketplace task ids in requests of at most 100, and a
 * key that changes only when a task joins, leaves or changes column. Sorted, so a poll that returns
 * the same tasks in another order is the same key and asks nothing new.
 */
export function moveOptionsBatches(columns: HomeResponse["columns"]): { batches: string[][]; key: string } {
  const placed = new Map<string, HomeColumn>();
  for (const column of HOME_COLUMNS) {
    for (const task of columns[homeColumnKey(column)].items) if (isMarketplaceTask(task)) placed.set(task.id, column);
  }
  const ids = [...placed.keys()].sort();
  const batches: string[][] = [];
  for (let start = 0; start < ids.length; start += MOVE_OPTIONS_BATCH_MAX) {
    batches.push(ids.slice(start, start + MOVE_OPTIONS_BATCH_MAX));
  }
  return { batches, key: ids.map((id) => `${id}:${placed.get(id)}`).join(",") };
}

/** The board with one task shown in another column; used for the optimistic move and its snap-back. */
export function moveTaskToColumn(
  columns: HomeResponse["columns"],
  taskId: string,
  to: HomeColumn,
): HomeResponse["columns"] {
  const from = HOME_COLUMNS.find((column) => columns[homeColumnKey(column)].items.some((task) => task.id === taskId));
  if (!from || from === to) return columns;
  const task = columns[homeColumnKey(from)].items.find((item) => item.id === taskId);
  if (!task) return columns;
  const fromKey = homeColumnKey(from);
  const toKey = homeColumnKey(to);
  return {
    ...columns,
    [fromKey]: {
      ...columns[fromKey],
      items: columns[fromKey].items.filter((item) => item.id !== taskId),
      total: Math.max(0, columns[fromKey].total - 1),
    },
    [toKey]: {
      ...columns[toKey],
      items: [{ ...task, column: to }, ...columns[toKey].items],
      total: columns[toKey].total + 1,
    },
  };
}

/**
 * What choosing a column does with the Marketplace's answer for it: nothing (no answer yet, or the
 * column the task is already in), a move, the finish flow (Done is refused with
 * `finish_flow_required`, which means "rate first"), or a refusal shown in the Marketplace's words.
 */
export type HomeMoveAction = "none" | "move" | "finish" | { refused: string };

export function homeMoveAction(option: HumanMoveOption | null | undefined): HomeMoveAction {
  if (!option) return "none";
  if (option.allowed) return option.reasonCode === ALREADY_THERE ? "none" : "move";
  return option.reasonCode === FINISH_FLOW_REQUIRED ? "finish" : { refused: option.reason };
}

/**
 * An AI card's answers, in the Marketplace's own vocabulary: the column it is already in reads as
 * `already_there`, every other column is allowed.
 *
 * Nothing is guessed about the worker's side. It decides the move when it lands — it refuses a task
 * whose Memory transfer is still moving — and the column it answers with is the one the card ends
 * up in. What these answers are for is narrower: the "Move to" menu and the landing slot read one
 * record per card, and an AI card has to be draggable through that same record rather than beside
 * it. Done is an ordinary move here, not a finish flow: that flow rates a Marketplace task, and
 * there is nobody on the other side of an AI task to rate.
 */
export function agentMoveOptions(task: HomeTask): HumanMoveOptions {
  return Object.fromEntries(
    HOME_COLUMNS.map((column) => [
      column,
      column === task.column
        ? { allowed: true as const, reasonCode: ALREADY_THERE }
        : { allowed: true as const, reasonCode: null },
    ]),
  ) as HumanMoveOptions;
}

/** Why a card waiting for a plan stays put: the board's own code, never the Marketplace's. */
const BILLING_HOLD_REASON_CODE = "billing_hold";

/**
 * A card waiting for a plan, answered by the board. A Talent brief has no Marketplace task yet, so
 * the Marketplace answers `not_found`; an AI task's owner has no plan, so the worker's plan guard
 * refuses the move before the task is read. Either way the board says it instead: its own column
 * is already there, every other one is refused with the worker's hold sentence, and nothing is sent.
 */
function heldMoveOptions(task: HomeTask): HumanMoveOptions {
  return Object.fromEntries(
    HOME_COLUMNS.map((column) => [
      column,
      column === task.column
        ? { allowed: true as const, reasonCode: ALREADY_THERE }
        : { allowed: false as const, reasonCode: BILLING_HOLD_REASON_CODE, reason: BILLING_HOLD_CONFLICT_MESSAGE },
    ]),
  ) as HumanMoveOptions;
}

/**
 * Whether a drop goes to the worker's move route. A card waiting for a plan never does: the board
 * answers it from `boardMoveOptionsFor`, the same way for an AI task and a Talent brief.
 */
export function movesThroughWorker(task: HomeTask): boolean {
  return !isMarketplaceTask(task) && !task.hold;
}

/**
 * The cards the board answers for itself: every AI card, and any card waiting for a plan.
 * Overlaid on the Marketplace's answers, so one record per card answers for every kind and the
 * menu and the drag read one thing. Derived from the columns rather than stored: these answers
 * change with the column a card is in, and the board already knows that, so nothing has to be
 * invalidated when a move lands.
 */
export function boardMoveOptionsFor(columns: HomeResponse["columns"]): Record<string, HumanMoveOptions> {
  const options: Record<string, HumanMoveOptions> = {};
  for (const column of HOME_COLUMNS) {
    for (const task of columns[homeColumnKey(column)].items) {
      if (task.hold) options[task.id] = heldMoveOptions(task);
      else if (!isMarketplaceTask(task)) options[task.id] = agentMoveOptions(task);
    }
  }
  return options;
}

/** One "Move to" entry: a column the task can be sent to, and the Marketplace's sentence when it has one. */
export interface MoveMenuEntry {
  column: HomeColumn;
  /** Refused outright; Done refused with `finish_flow_required` is not blocked, it opens the rating dialog. */
  blocked: boolean;
  reason: string | null;
}

/**
 * The card's "Move to" entries. The column the task is already in (`already_there`) is not
 * offered; a column the Marketplace refuses stays listed with its own sentence, so a keyboard user
 * hears why too.
 */
export function moveMenuEntries(options: HumanMoveOptions): MoveMenuEntry[] {
  return HOME_COLUMNS.filter((column) => options[column].reasonCode !== ALREADY_THERE).map((column) => {
    const option = options[column];
    return {
      column,
      blocked: typeof homeMoveAction(option) === "object",
      reason: option.allowed ? null : option.reason,
    };
  });
}

/** The board without one task: an archived card leaves whichever column held it. */
export function removeTaskFromColumns(columns: HomeResponse["columns"], taskId: string): HomeResponse["columns"] {
  const from = HOME_COLUMNS.find((column) => columns[homeColumnKey(column)].items.some((task) => task.id === taskId));
  if (!from) return columns;
  const key = homeColumnKey(from);
  return {
    ...columns,
    [key]: {
      ...columns[key],
      items: columns[key].items.filter((item) => item.id !== taskId),
      total: Math.max(0, columns[key].total - 1),
    },
  };
}
