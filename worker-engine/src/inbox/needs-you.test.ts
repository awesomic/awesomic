import { expect, test } from "bun:test";
import { parseNeedsYouCursor } from "./needs-you.ts";

test("cursor accepts only stable date/type/chat tuples", () => {
  expect(parseNeedsYouCursor(null)).toEqual([null, null, null]);
  for (const value of [
    "garbage",
    Buffer.from(JSON.stringify(["no", "dm", "no"])).toString("base64url"),
    Buffer.from(JSON.stringify([new Date().toISOString(), "unknown", "00000000-0000-0000-0000-000000000001"])).toString(
      "base64url",
    ),
  ])
    expect(() => parseNeedsYouCursor(value)).toThrow("Invalid inbox cursor");
  const tuple: [string, string, string] = [
    "2026-10-28T00:00:00.000Z",
    "mention",
    "00000000-0000-0000-0000-000000000001",
  ];
  expect(parseNeedsYouCursor(Buffer.from(JSON.stringify(tuple)).toString("base64url"))).toEqual(tuple);
});

test("cursor accepts the unread reason", () => {
  const tuple: [string, string, string] = [
    "2020-01-01T00:00:00.000Z",
    "unread",
    "00000000-0000-0000-0000-000000000001",
  ];
  expect(parseNeedsYouCursor(Buffer.from(JSON.stringify(tuple)).toString("base64url"))).toEqual(tuple);
});
