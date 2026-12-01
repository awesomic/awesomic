import { HOME_COLUMNS, type HomeColumn, type HomeResponse, homeColumnKey } from "@/api/home";
import type { HumanMoveOption } from "@/api/human-task";
import { homeMoveAction } from "./home-task-moves";

/**
 * Whether a press on a movable card may become a drag: a mouse press only. A finger scrolls the
 * board, and a pen on a touch screen would be taken for a scroll and cancelled mid-drag (the card
 * keeps native panning so a finger can still scroll it); both use the card menu's "Move to". A
 * press on one of the card's own controls (the "…" menu) keeps that control's click.
 */
export function startsCardDrag(press: { pointerType: string; onControl: boolean }): boolean {
  return press.pointerType === "mouse" && !press.onControl;
}

/** The drag preview's top-left corner, so the card stays under the pointer where it was grabbed. */
export function previewOrigin(grab: { x: number; y: number }, pointer: { x: number; y: number }) {
  return { x: pointer.x - grab.x, y: pointer.y - grab.y };
}

/**
 * What a release does with the card:
 * - `land`: the move goes ahead (or the rating dialog opens for Done), so the preview settles
 *   into the target column.
 * - `refuse`: the owning system refused that column; the preview returns and the move is still
 *   requested so the customer reads the reason, as before.
 * - `return`: nothing to do (no column, its own column, no answer yet); the preview returns.
 */
export type CardDropOutcome = "land" | "refuse" | "return";

export function cardDropOutcome(
  from: HomeColumn,
  to: HomeColumn | null,
  option: HumanMoveOption | null | undefined,
): CardDropOutcome {
  if (!to || to === from) return "return";
  const action = homeMoveAction(option);
  if (action === "move" || action === "finish") return "land";
  return action === "none" ? "return" : "refuse";
}

/**
 * What a release does after the preview settled: whether the move is requested (a refused column
 * still is, so the customer reads the reason) and whether the card is remembered as landed (only
 * a landing can come back).
 */
export function dropEffect(outcome: CardDropOutcome): { requestMove: boolean; landed: boolean } {
  return { requestMove: outcome !== "return", landed: outcome === "land" };
}

/**
 * What happened to the last card that landed: `held` once the board shows it in the column it
 * landed in, `returned` when it shows up in another one (the move was refused by the server or
 * the rating dialog was cancelled), `unknown` while it is in neither yet.
 */
export function landedCardState(
  landed: { taskId: string; column: HomeColumn },
  columns: HomeResponse["columns"],
): "held" | "returned" | "unknown" {
  const shownIn = HOME_COLUMNS.find((column) =>
    columns[homeColumnKey(column)].items.some((task) => task.id === landed.taskId),
  );
  if (!shownIn) return "unknown";
  return shownIn === landed.column ? "held" : "returned";
}
