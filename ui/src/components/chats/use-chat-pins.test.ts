import { expect, test } from "bun:test";
import type { Msg } from "@/api/chat-v1-types";
import { overlayPins, pinCountLabel, pinOf, withoutPin, withPinState } from "./pin-state";
import { pinnedAgo } from "./pinned-messages";

const msg = (id: string, pinAt?: string): Msg =>
  ({
    id,
    body: id,
    deleted: false,
    ...(pinAt ? { pin: { byUserId: "u", byName: "Daria", at: pinAt } } : {}),
  }) as unknown as Msg;

test("the pinned list keeps the newest pin first and drops unpinned or deleted messages", () => {
  const older = msg("a", "2026-11-03T09:00:00.000Z");
  const newer = msg("b", "2026-11-03T10:00:00.000Z");
  expect(withPinState([older], newer).map((m) => m.id)).toEqual(["b", "a"]);
  expect(withPinState([newer, older], msg("b")).map((m) => m.id)).toEqual(["a"]);
  expect(withPinState([newer], { ...newer, deleted: true })).toEqual([]);
});

test("feed rows take the pinned list's state and keep their identity when it already matches", () => {
  const pinned = msg("a", "2026-11-03T09:00:00.000Z");
  const plain = msg("b");
  const stale = msg("c", "2026-11-03T08:00:00.000Z");
  const complete = { pins: [pinned], complete: true, unpinned: new Set<string>() };
  const [a, b, c] = overlayPins([msg("a"), plain, stale], complete);
  expect(a?.pin).toEqual(pinned.pin);
  expect(b).toBe(plain);
  expect(c && "pin" in c).toBe(false);
  const same = msg("a", "2026-11-03T09:00:00.000Z");
  expect(overlayPins([same], complete)[0]).toBe(same);
});

test("an incomplete or unread list keeps a row's own pin unless it was unpinned here", () => {
  const older = msg("c", "2026-11-03T08:00:00.000Z");
  const incomplete = { pins: [], complete: false, unpinned: new Set<string>() };
  expect(overlayPins([older], incomplete)[0]).toBe(older);
  const [gone] = overlayPins([older], { ...incomplete, unpinned: new Set(["c"]) });
  expect(gone && "pin" in gone).toBe(false);
});

// The previous release's worker, still live while the new UI rolls out, sends only `pinned`.
const legacy = (id: string, at: string, byName: string | null = "Daria"): Msg =>
  ({ id, body: id, deleted: false, pinned: { at, byId: "u", byName } }) as unknown as Msg;

test("a message pinned by the previous release's worker still reads as pinned", () => {
  expect(pinOf(legacy("a", "2026-11-03T09:00:00.000Z"))).toEqual({
    byUserId: "u",
    byName: "Daria",
    at: "2026-11-03T09:00:00.000Z",
  });
  expect(pinOf(legacy("a", "2026-11-03T09:00:00.000Z", null))?.byName).toBe("Former member");
  expect(pinOf(msg("b"))).toBeUndefined();
  const both = { ...legacy("c", "2026-11-03T08:00:00.000Z"), pin: { byUserId: "v", byName: "Olivia", at: "x" } } as Msg;
  expect(pinOf(both)?.byName).toBe("Olivia");
  expect(pinOf(withoutPin(both))).toBeUndefined();
});

test("legacy pins sort, stay in the list, and leave feed rows once unpinned", () => {
  const older = legacy("a", "2026-11-03T09:00:00.000Z");
  const newer = legacy("b", "2026-11-03T10:00:00.000Z");
  expect(withPinState([older], newer).map((m) => m.id)).toEqual(["b", "a"]);
  const row = legacy("a", "2026-11-03T09:00:00.000Z");
  expect(overlayPins([row], { pins: [older], complete: true, unpinned: new Set() })[0]).toBe(row);
  const [gone] = overlayPins([row], { pins: [], complete: true, unpinned: new Set() });
  expect(gone && pinOf(gone)).toBeUndefined();
});

test("pin age reads in minutes, hours, then days", () => {
  const now = Date.parse("2026-11-03T12:00:00.000Z");
  expect(pinnedAgo("2026-11-03T11:59:50.000Z", now)).toBe("1m ago");
  expect(pinnedAgo("2026-11-03T07:00:00.000Z", now)).toBe("5h ago");
  expect(pinnedAgo("2026-11-01T12:00:00.000Z", now)).toBe("2d ago");
});

test("the pinned count reads N+ while the list holds fewer than are pinned", () => {
  expect(pinCountLabel(3, true)).toBe("3");
  expect(pinCountLabel(100, false)).toBe("100+");
});
