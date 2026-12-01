import { expect, test } from "bun:test";
import { pinnedChatIds } from "./use-chat-pin";

const rows = [
  { id: "a", pinned: true },
  { id: "b", pinned: false },
  { id: "c", pinned: true },
];

test("the list says which chats are pinned", () => {
  expect([...pinnedChatIds(rows, {})].sort()).toEqual(["a", "c"]);
});

test("a pin or unpin made in this session wins over the list until the list catches up", () => {
  const ids = pinnedChatIds(rows, { b: { pinned: true }, c: { pinned: false }, z: { pinned: true } });
  expect([...ids].sort()).toEqual(["a", "b", "z"]);
});

test("a toggle settled before the list was requested gives way to the list, a chat the list lacks included", () => {
  const overrides = {
    b: { pinned: true, settledAt: 100 },
    c: { pinned: false, settledAt: 100 },
    z: { pinned: true, settledAt: 100 },
  };
  expect([...pinnedChatIds(rows, overrides, 200)].sort()).toEqual(["a", "c"]);
  expect([...pinnedChatIds(rows, overrides, 50)].sort()).toEqual(["a", "b", "z"]);
});
