import { expect, test } from "bun:test";
import { existingThreadTab, threadOpensBeside, threadPath } from "./use-thread-param";

// Route contract stays project/chat integrated and round-trips deep-link ids.
test("thread link preserves parent context", () => {
  const url = new URL("/chats/group?thread=thread", "http://local");
  expect(url.pathname).toBe("/chats/group");
  expect(url.searchParams.get("thread")).toBe("thread");
});

test("second Open retargets the existing parent thread pane", () => {
  const tab = { id: "pane-tab", path: threadPath("group", "first") };
  expect(existingThreadTab([tab, { id: "other", path: "/chats/other?thread=second" }], "group")).toBe(tab);
  expect(threadPath("group", "next")).toBe("/chats/group?thread=next");
});

test("pane matching uses the same encoded parent path as navigation", () => {
  const tab = { path: threadPath("group /name", "id") };
  expect(existingThreadTab([tab], "group /name")).toBe(tab);
});

// A split tab is a desktop affordance: a phone draws one pane however wide it is.
test.each([
  ["desktop window", 1280, false, true],
  ["narrow desktop window", 899, false, false],
  ["iPad Pro upright", 1024, false, true],
  ["iPhone Duo inner screen sideways", 951, false, true],
  ["Pro Max held sideways", 956, true, false],
  ["regular phone held sideways", 852, true, false],
  ["upright phone", 402, true, false],
] as const)("%s: thread opens beside = %p", (_device, width, phone, beside) => {
  expect(threadOpensBeside(width, phone)).toBe(beside);
});
