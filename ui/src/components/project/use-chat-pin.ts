import { useCallback, useMemo } from "react";
import { toast } from "sonner";
import type { Row } from "../../api/chat-v1-types";
import { useChatPinsStore } from "../../stores/chat-pins-store";
import { refreshPeopleRecents } from "../chats/people-recents-store";
import { usePeopleRecents } from "./people-recents";

/**
 * The chats this person pinned: what the sidebar list says, with a pin or unpin made in this session on
 * top while it is newer than the list (a toggle that settled after the list was requested). A later list
 * wins, absent chats included (a pin brings its chat into the list), so a pin changed on another device shows up here.
 */
export function pinnedChatIds(
  rows: readonly Pick<Row, "id" | "pinned">[],
  overrides: Readonly<Record<string, { pinned: boolean; settledAt?: number }>>,
  requestedAt = 0,
): Set<string> {
  const ids = new Set(rows.filter((row) => row.pinned).map((row) => row.id));
  for (const [id, override] of Object.entries(overrides)) {
    if ((override.settledAt ?? Number.POSITIVE_INFINITY) <= requestedAt) continue;
    if (override.pinned) ids.add(id);
    else ids.delete(id);
  }
  return ids;
}

export function usePinnedChatIds(): ReadonlySet<string> {
  const { rows, requestedAt } = usePeopleRecents();
  const overrides = useChatPinsStore((state) => state.overrides);
  return useMemo(() => pinnedChatIds(rows, overrides, requestedAt), [rows, overrides, requestedAt]);
}

/**
 * Whether a chat is pinned and the action that flips it. `kind` is the chat's kind; agent chats pass "agent".
 * `available` is false when the sidebar list that carries pins is not there (a team without chat v1): the
 * row then offers no pin, rather than one that never shows as pinned.
 */
export function useChatPin(id: string, kind: Row["kind"]) {
  const pinnedIds = usePinnedChatIds();
  const { enabled } = usePeopleRecents();
  const togglePinned = useChatPinsStore((state) => state.togglePinned);
  const pinned = pinnedIds.has(id);
  const toggle = useCallback(() => {
    togglePinned(id, !pinned, kind)
      .then(refreshPeopleRecents)
      .catch(() => toast.error("Couldn’t update the pin. Try again."));
  }, [id, kind, pinned, togglePinned]);
  return { pinned, toggle, available: enabled };
}
