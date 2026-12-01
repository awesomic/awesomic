import { expect, test } from "bun:test";
import { packForSend } from "../pack-task";

test("only a Human task for the vetted expert spends the pack, never a teammate's", () => {
  const pack = { id: "pack-1" };
  expect(packForSend("human", false, pack)).toBe(pack);
  expect(packForSend("human", true, pack)).toBeNull();
  expect(packForSend("agent", false, pack)).toBeNull();
  expect(packForSend("human", false, null)).toBeNull();
});
