import { describe, expect, test } from "bun:test";
import { escapeLikePattern } from "../like-escape.ts";

describe("escapeLikePattern", () => {
  test("escapes the pattern characters and the escape character itself", () => {
    expect(escapeLikePattern("50%_off")).toBe("50\\%\\_off");
    expect(escapeLikePattern("a\\b")).toBe("a\\\\b");
    expect(escapeLikePattern("\\%")).toBe("\\\\\\%");
  });

  test("leaves ordinary text, quotes and an empty string as they are", () => {
    expect(escapeLikePattern("brew'mont@x.test")).toBe("brew'mont@x.test");
    expect(escapeLikePattern("")).toBe("");
  });
});
