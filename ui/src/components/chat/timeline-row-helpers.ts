export function mergeSequencedTimelineRows<T extends { sortMs: number }>(
  sequencedRows: readonly T[],
  unsequencedRows: readonly T[],
): T[] {
  const buckets = Array.from({ length: sequencedRows.length + 1 }, () => [] as T[]);
  for (const row of [...unsequencedRows].sort((a, b) => a.sortMs - b.sortMs)) {
    let slot = sequencedRows.length;
    const firstRow = sequencedRows[0];
    if (firstRow && row.sortMs < firstRow.sortMs) slot = 0;
    for (let index = 0; index < sequencedRows.length - 1; index += 1) {
      const leftRow = sequencedRows[index];
      const rightRow = sequencedRows[index + 1];
      if (!leftRow || !rightRow) continue;
      if (
        row.sortMs >= Math.min(leftRow.sortMs, rightRow.sortMs) &&
        row.sortMs <= Math.max(leftRow.sortMs, rightRow.sortMs)
      ) {
        slot = index + 1;
        break;
      }
    }
    buckets[slot]?.push(row);
  }
  return sequencedRows
    .flatMap((row, index) => [...(buckets[index] ?? []), row])
    .concat(buckets[sequencedRows.length] ?? []);
}

export type TurnRowPart = "turn-start" | "reply" | "work-preview" | "activity";

type TurnRow = { turnPart?: TurnRowPart | undefined };

/**
 * Which part of a turn a transcript row is. Rows that fold into the phone
 * reasoning card are `activity`; user messages and boot notes start a turn;
 * other assistant messages are replies. Other envelopes have none.
 */
export function timelineTurnPart(
  content: { type: string; role?: string },
  foldsIntoActivity: boolean,
): TurnRowPart | undefined {
  if (foldsIntoActivity) return "activity";
  if (content.type === "boot_note") return "turn-start";
  if (content.type !== "message") return undefined;
  return content.role === "user" ? "turn-start" : "reply";
}

function isTurnCard(row: TurnRow | undefined): boolean {
  return row?.turnPart === "work-preview" || row?.turnPart === "activity";
}

/**
 * Top spacing for the row at `index`. On phones the reasoning card under a
 * reply — saved, or still streaming above it (`followsStream`) — clears the
 * reply by 16px (`mt-4`; the card's own `my-2` collapses into it). Every other
 * row keeps `gap`.
 */
export function timelineRowGap(
  rows: readonly TurnRow[],
  index: number,
  isMobile: boolean,
  gap: string,
  followsStream = false,
): string {
  const followsReply = followsStream || rows[index - 1]?.turnPart === "reply";
  return isMobile && isTurnCard(rows[index]) && followsReply ? "mt-4" : gap;
}

/**
 * Phone order: each turn's Work Preview and every other row that folds into
 * the reasoning card move to the end of the turn, preview first, so the turn
 * shows one card and it is always the turn's last row — below every reply,
 * from the first event to after reload. Other rows keep their order.
 */
export function placeTurnActivityLast<T extends TurnRow>(rows: readonly T[]): T[] {
  const out: T[] = [];
  let rest: T[] = [];
  let card: T[] = [];
  const flush = () => {
    out.push(...rest, ...card);
    rest = [];
    card = [];
  };
  for (const row of rows) {
    if (row.turnPart === "turn-start" || row.turnPart === "work-preview") flush();
    if (row.turnPart === "turn-start") out.push(row);
    else if (isTurnCard(row)) card.push(row);
    else rest.push(row);
  }
  flush();
  return out;
}

/**
 * Index of the phone's trailing reasoning card, or -1. The live reply streams
 * outside the row list, so the chat renders this card after the stream to keep
 * it under the reply while it is being written, not only once it is saved.
 */
export function trailingTurnCardIndex(rows: readonly TurnRow[], isMobile: boolean): number {
  return isMobile && isTurnCard(rows.at(-1)) ? rows.length - 1 : -1;
}
