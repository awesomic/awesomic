import { describe, expect, test } from "bun:test";
import {
  type PendingArchivedChat,
  selectRemainingLegacyArchiveIds,
  selectSettledArchivedChatIds,
} from "../archived-chat-suppression";

const pendingChat = (over: Partial<PendingArchivedChat> = {}): PendingArchivedChat => ({
  confirmed: false,
  confirmedAtRevision: 0,
  ...over,
});

describe("selectSettledArchivedChatIds", () => {
  test("holds while the archive request is still in flight", () => {
    expect(selectSettledArchivedChatIds(new Map([["a", pendingChat()]]), 9)).toEqual([]);
  });

  test("holds after confirmation until a projection arrives", () => {
    const pending = new Map([["a", pendingChat({ confirmed: true, confirmedAtRevision: 4 })]]);
    // A response that started before the archive can still be in flight here.
    expect(selectSettledArchivedChatIds(pending, 4)).toEqual([]);
    expect(selectSettledArchivedChatIds(pending, 5)).toEqual(["a"]);
  });

  test("a collapsed project reporting no chats is not treated as evidence", () => {
    // Only the revision counter decides, so an empty rail cannot release early.
    const pending = new Map([["a", pendingChat({ confirmed: true, confirmedAtRevision: 7 })]]);
    expect(selectSettledArchivedChatIds(pending, 7)).toEqual([]);
  });

  test("releases every chat whose turn has come, and nothing when nothing is pending", () => {
    const pending = new Map([
      ["a", pendingChat({ confirmed: true, confirmedAtRevision: 1 })],
      ["b", pendingChat({ confirmed: true, confirmedAtRevision: 3 })],
      ["c", pendingChat()],
    ]);
    expect(selectSettledArchivedChatIds(pending, 2)).toEqual(["a"]);
    expect(selectSettledArchivedChatIds(pending, 4).sort()).toEqual(["a", "b"]);
    expect(selectSettledArchivedChatIds(new Map(), 99)).toEqual([]);
  });
});

describe("selectRemainingLegacyArchiveIds", () => {
  test("keeps every id whose archive request has not succeeded yet", () => {
    // The interrupted migration: nothing confirmed, so nothing may be dropped.
    expect(selectRemainingLegacyArchiveIds(["a", "b", "c"], [])).toEqual(["a", "b", "c"]);
  });

  test("drops only the ids the server confirmed", () => {
    expect(selectRemainingLegacyArchiveIds(["a", "b", "c"], ["b"])).toEqual(["a", "c"]);
  });

  test("empties once every id has been migrated", () => {
    expect(selectRemainingLegacyArchiveIds(["a", "b"], ["b", "a"])).toEqual([]);
  });
});
