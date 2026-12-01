import { expect, test } from "bun:test";
import { isPaddedBase64 } from "../base64.ts";

test("accepts padded standard base64 and nothing else", () => {
  for (const valid of ["", "QQ==", "QUI=", "QUJD", "iVBORw0KGgo=", "+/+/"]) expect(isPaddedBase64(valid)).toBe(true);
  for (const invalid of ["Q", "QQ", "QQ=", "Q===", "QQ==QQ==", "QU I=", "QUJD\n", "QU-_", "not base64!"]) {
    expect(isPaddedBase64(invalid)).toBe(false);
  }
});

// Production 23.10: Bun's regex engine returns false, without throwing, for
// `^(?:[A-Za-z0-9+/]{4})*…$` once a string passes 8,257,528 characters — a
// 2048x2048 GPT Image 2.5 PNG is ~9.5–10.4M base64 characters.
test("accepts base64 past the size where a repeated-group pattern silently fails", () => {
  const large = Buffer.alloc(7_500_000, 0xa7).toString("base64");
  expect(large.length).toBeGreaterThan(8_257_528);
  expect(isPaddedBase64(large)).toBe(true);
  expect(isPaddedBase64(`${large.slice(0, -4)}!AAA`)).toBe(false);
});
