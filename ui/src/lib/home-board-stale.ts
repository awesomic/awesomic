/** Fired when a task's place on My tasks changed outside the board (an Undo from a chat page). */
export const HOME_BOARD_STALE_EVENT = "home-board-stale";

export function announceHomeBoardStale(): void {
  window.dispatchEvent(new Event(HOME_BOARD_STALE_EVENT));
}
