import { describe, expect, it } from "bun:test";
import { isAwesomicProjectLink, normalizeProjectLink, parseTagInput } from "../trend-submission-link";

const ORIGIN = "https://app.example.test";

describe("trend submission link", () => {
  it("admits only a task, showcase or share preview", () => {
    expect(isAwesomicProjectLink(`${ORIGIN}/tasks/0a1b2c3d-4e5f`)).toBe(true);
    expect(isAwesomicProjectLink(`${ORIGIN}/showcase/0a1b2c3d`)).toBe(true);
    expect(isAwesomicProjectLink(`${ORIGIN}/share/agent/abc/preview`)).toBe(true);
    expect(isAwesomicProjectLink(`${ORIGIN}/file/abc`)).toBe(false);
    expect(isAwesomicProjectLink("not a url")).toBe(false);
  });

  it("opens a task link in preview mode without rewriting a share preview or an explicit preview flag", () => {
    expect(normalizeProjectLink(`${ORIGIN}/tasks/abc`)).toBe(`${ORIGIN}/tasks/abc?preview=1`);
    expect(normalizeProjectLink(`${ORIGIN}/tasks/abc?preview=0`)).toBe(`${ORIGIN}/tasks/abc?preview=0`);
    expect(normalizeProjectLink(`${ORIGIN}/share/agent/abc/preview`)).toBe(`${ORIGIN}/share/agent/abc/preview`);
  });

  it("splits tags, trims them and drops repeats and blanks", () => {
    expect(parseTagInput(" AI , Editorial ,, AI , ")).toEqual(["AI", "Editorial"]);
    expect(parseTagInput("")).toEqual([]);
  });
});
