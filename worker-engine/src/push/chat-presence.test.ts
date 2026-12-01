import { expect, test } from "bun:test";
import { focusedChatUsers } from "./chat-presence.ts";

test("focus fanout uses one batched read", async () => {
  let reads = 0;
  const found = await focusedChatUsers(
    {
      exists: async () => {
        throw Error("not batched");
      },
      mget: async (...keys: string[]) => {
        reads++;
        expect(keys).toEqual(["chat:focused:a:c", "chat:focused:b:c"]);
        return ["1", null];
      },
    },
    ["a", "b"],
    "c",
  );
  expect([...found]).toEqual(["a"]);
  expect(reads).toBe(1);
});
test("older Redis adapter checks focus with bounded concurrency", async () => {
  let active = 0,
    maximum = 0;
  const ids = Array.from({ length: 25 }, (_, i) => String(i));
  const found = await focusedChatUsers(
    {
      exists: async () => {
        active++;
        maximum = Math.max(maximum, active);
        await Promise.resolve();
        active--;
        return 1;
      },
    },
    ids,
    "c",
  );
  expect(found.size).toBe(25);
  expect(maximum).toBeLessThanOrEqual(8);
});
