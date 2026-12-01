import { describe, expect, test } from "bun:test";
import { splitMentions } from "./mention-segments";

describe("splitMentions", () => {
  test("marks a mentioned name and keeps the prose around it", () => {
    expect(splitMentions("@Daria Designer can you check?", ["Daria Designer"])).toEqual([
      { kind: "mention", text: "@Daria Designer" },
      { kind: "text", text: " can you check?" },
    ]);
  });

  test("prefers the longer name and ignores names not in the list", () => {
    expect(splitMentions("hi @Maya Marketer and @Bob", ["Maya", "Maya Marketer"])).toEqual([
      { kind: "text", text: "hi " },
      { kind: "mention", text: "@Maya Marketer" },
      { kind: "text", text: " and @Bob" },
    ]);
  });

  test("does not match inside a longer word", () => {
    expect(splitMentions("@Mayan ruins", ["Maya"])).toEqual([{ kind: "text", text: "@Mayan ruins" }]);
  });

  test("returns the text whole when nobody is mentioned", () => {
    expect(splitMentions("plain", [])).toEqual([{ kind: "text", text: "plain" }]);
  });
});
