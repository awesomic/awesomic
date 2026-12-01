import { expect, test } from "bun:test";
import { primaryLookupFailure, resolvePrimaryRoute } from "./primary-route";

test("visible primary group and DM resolve to shared chat surface", () => {
  for (const kind of ["group_chat", "dm"])
    expect(resolvePrimaryRoute("task", [{ chatId: "people", kind, role: "primary", unlinkedAt: null }])).toEqual({
      kind: "chat",
      chatId: "people",
    });
});
test("adopted agent and Human primaries redirect to their actual chat IDs", () => {
  for (const kind of ["agent", "human"])
    expect(
      resolvePrimaryRoute("work-item", [
        { chatId: "adopted", kind, role: "primary", unlinkedAt: null },
        { chatId: "placeholder", kind: "agent", role: "related", unlinkedAt: null },
      ]),
    ).toEqual({ kind: "redirect", chatId: "adopted" });
});
test("private or detached primary links never fall back to unrelated visible chats", () => {
  expect(
    resolvePrimaryRoute("task", [{ chatId: "visible-related", kind: "agent", role: "related", unlinkedAt: null }]),
  ).toEqual({ kind: "unavailable" });
  expect(
    resolvePrimaryRoute("task", [{ chatId: "detached", kind: "agent", role: "primary", unlinkedAt: "now" }]),
  ).toEqual({ kind: "unavailable" });
});
test("original agent or Human task identity retains its existing page", () => {
  expect(resolvePrimaryRoute("same", [{ chatId: "same", kind: "agent", role: "primary", unlinkedAt: null }])).toEqual({
    kind: "legacy",
  });
});

test("only no-work-item 404 falls back; private and failed lookups remain closed", () => {
  expect(primaryLookupFailure(404)).toEqual({ kind: "legacy" });
  for (const status of [403, 401, 500, undefined])
    expect(primaryLookupFailure(status)).toEqual({ kind: "unavailable" });
});
