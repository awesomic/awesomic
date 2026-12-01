import { defaultRangeExtractor, type Range, type VirtualItem } from "@tanstack/react-virtual";
import type { TaskConversationItem } from "../api/task-conversation";

/** The newest history rows stay mounted: they sit right above the live turn, where tail-follow lands. */
export const CHAT_PINNED_TAIL_ROWS = 3;
/** Rows mounted past each edge of the view, so a fast fling paints rows instead of an empty band. */
export const CHAT_ROW_OVERSCAN = 10;
/** The vertical space between two history rows (the list's former `space-y-4`). */
export const CHAT_ROW_GAP_PX = 16;
/** How many chats keep their measured row heights after their timeline unmounts. */
export const CHAT_REMEMBERED_ROW_SIZE_TASKS = 8;

const DAY_DIVIDER_PX = 44;
const MESSAGE_FRAME_PX = 72;
const LINE_PX = 22;
const ASSISTANT_CHARS_PER_LINE = 90;
const USER_CHARS_PER_LINE = 60;
const MAX_ESTIMATED_LINES = 120;

function textLines(text: string, charsPerLine: number): number {
  let lines = 0;
  for (const paragraph of text.split("\n")) lines += Math.max(1, Math.ceil(paragraph.length / charsPerLine));
  return Math.min(MAX_ESTIMATED_LINES, lines);
}

/**
 * A first guess at a history row's height before it is measured. Only rows the
 * reader has not seen yet use it; a close guess keeps the scrollbar steady and
 * the correction small once the row mounts and reports its real height.
 */
export function estimateConversationRowSize(item: TaskConversationItem, hasDayDivider: boolean): number {
  const divider = hasDayDivider ? DAY_DIVIDER_PX : 0;
  switch (item.type) {
    case "message":
      return (
        divider +
        MESSAGE_FRAME_PX +
        LINE_PX * textLines(item.text, item.role === "user" ? USER_CHARS_PER_LINE : ASSISTANT_CHARS_PER_LINE)
      );
    case "instant_read":
      return divider + MESSAGE_FRAME_PX + LINE_PX * textLines(item.text, ASSISTANT_CHARS_PER_LINE);
    case "tool_group":
      return divider + (item.previews.length > 0 ? 44 : 28);
    case "file":
      return divider + 64;
    case "question":
      return divider + 220;
    case "plan_card":
      return divider + 160;
    case "error":
      return divider + 96;
    case "compact_marker":
      return divider + 40;
    case "lifecycle":
    case "model_fallback":
    case "answer":
      return divider + 24;
    default: {
      const _never: never = item;
      void _never;
      return divider + 48;
    }
  }
}

const NO_ROW_ALIASES: ReadonlyMap<string, readonly string[]> = new Map();

/**
 * Where the row with `key` sits in `rows`. A merged tool-group row answers to the id of every stored group it
 * sums (`aliasIds`): when an older page changes which group leads it, the row the reader was on is still found.
 */
export function rowIndexOfKey(
  rows: readonly TaskConversationItem[],
  key: string | undefined,
  aliasIds: ReadonlyMap<string, readonly string[]> = NO_ROW_ALIASES,
): number {
  if (key === undefined) return -1;
  const direct = rows.findIndex((row) => row.id === key);
  if (direct >= 0) return direct;
  return rows.findIndex((row) => aliasIds.get(row.id)?.includes(key) ?? false);
}

/**
 * The rows to mount: the view plus overscan, the newest rows, and the row that
 * last held focus (unmounting it would drop the reader's keyboard place, or a
 * menu or dialog that row opened).
 */
export function conversationRowIndexes(range: Range, pinnedIndex: number | null): number[] {
  const indexes = new Set(defaultRangeExtractor(range));
  for (let index = Math.max(0, range.count - CHAT_PINNED_TAIL_ROWS); index < range.count; index += 1) {
    indexes.add(index);
  }
  if (pinnedIndex !== null && pinnedIndex >= 0 && pinnedIndex < range.count) indexes.add(pinnedIndex);
  return [...indexes].sort((a, b) => a - b);
}

/**
 * Whether a row's new height must move the scroll to keep the reader's line
 * still: a first measurement when the row starts above the view top, a later
 * one only when the whole row is above it (a row crossing the top grows below
 * the reader's line). Unlike the library default this also holds while the
 * reader scrolls up, which is exactly when rows above mount and settle.
 *
 * While the chat follows its latest message, tail-follow alone moves the view:
 * a move up made here arrives as a scroll event tail-follow reads as the reader
 * leaving live, and a short window, which mounts the rows above late, then
 * stops above the latest message behind "Jump to latest".
 */
export function rowResizeMovesView(row: {
  start: number;
  end: number;
  firstMeasure: boolean;
  viewTop: number;
  followsTail: boolean;
}): boolean {
  if (row.followsTail) return false;
  return row.firstMeasure ? row.start < row.viewTop : row.end <= row.viewTop;
}

const rememberedRowSizes = new Map<string, VirtualItem[]>();

/** Keeps a chat's measured row heights, so reopening it restores the reader's place without re-guessing. */
export function rememberConversationRowSizes(taskId: string, sizes: VirtualItem[]): void {
  rememberedRowSizes.delete(taskId);
  if (sizes.length === 0) return;
  rememberedRowSizes.set(taskId, sizes);
  for (const oldest of rememberedRowSizes.keys()) {
    if (rememberedRowSizes.size <= CHAT_REMEMBERED_ROW_SIZE_TASKS) break;
    rememberedRowSizes.delete(oldest);
  }
}

const NO_ROW_SIZES: VirtualItem[] = [];

export function recallConversationRowSizes(taskId: string): VirtualItem[] {
  return rememberedRowSizes.get(taskId) ?? NO_ROW_SIZES;
}

/**
 * The rows added after the last row the reader had, or none: an earlier page
 * arriving above leaves the last row where it was, and a first render has no
 * last row to compare with.
 */
export function appendedTailRows<T extends { id: string }>(previousLastId: string | null, rows: readonly T[]): T[] {
  if (previousLastId === null) return [];
  const index = rows.findIndex((row) => row.id === previousLastId);
  return index < 0 ? [] : rows.slice(index + 1);
}

/** What a screen reader hears for replies that settled at the tail: their text, capped. */
export function tailAnnouncement(rows: readonly TaskConversationItem[]): string {
  const text = rows
    .flatMap((row) => (row.type === "message" && row.role === "assistant" ? [row.text.trim()] : []))
    .filter(Boolean)
    .join("\n");
  return text.length > CHAT_TAIL_ANNOUNCEMENT_CHARS ? `${text.slice(0, CHAT_TAIL_ANNOUNCEMENT_CHARS)}…` : text;
}

export const CHAT_TAIL_ANNOUNCEMENT_CHARS = 600;
