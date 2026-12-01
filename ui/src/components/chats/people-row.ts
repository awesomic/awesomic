import type { Row } from "../../api/chat-v1-types";

/**
 * A feed row as the sidebar holds it: the wire row, plus what the UI adds when it folds the agent threads a
 * reader follows into their group (`foldThreadsIntoGroups`). The extra fields never travel on the wire, so they
 * stay out of `Row`, which mirrors the worker's type exactly.
 */
export type PeopleRow = Row & {
  /** The newest of the folded threads that has something unread, so the group's row opens on it. */
  unreadThreadId?: string;
  /**
   * Set on every group that has followed threads folded into it (`unreadThreadId` only when one of them is
   * unread): the group's own newest activity, and the unread threads with their own times, so "Mark as read"
   * can write each chat's receipt at its own activity.
   */
  folded?: { ownLastActivityAt: string; unreadThreads: { id: string; lastActivityAt: string }[] };
};
