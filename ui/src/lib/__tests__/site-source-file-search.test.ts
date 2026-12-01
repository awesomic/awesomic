import { expect, test } from "bun:test";
import { matchSourceFileKeywords } from "../site-source-file-search";

const id = "fe0c4a7e-0000-4000-8000-000000000055";

test("shows every file while the search is empty or blank", () => {
  expect(matchSourceFileKeywords(id, "", ["site/page-10.html"])).toBe(1);
  expect(matchSourceFileKeywords(id, "   ", ["site/page-10.html"])).toBe(1);
});

test("matches a path substring regardless of case", () => {
  expect(matchSourceFileKeywords(id, "PAGE-55", ["site/5/page-550.html"])).toBe(1);
  expect(matchSourceFileKeywords(id, "page-55", ["site/0/page-50.html"])).toBe(0);
});

test("never matches through the item's id", () => {
  expect(matchSourceFileKeywords(id, "fe0c", ["site/page-10.html"])).toBe(0);
  expect(matchSourceFileKeywords(id, "fe0c", undefined)).toBe(0);
});
