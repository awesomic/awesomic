import { describe, expect, test } from "bun:test";
import { handOffNewChatFiles, takeHandedOffNewChatFiles } from "../new-chat-file-handoff";

const file = (name: string) => new File(["x"], name, { type: "text/plain" });

describe("new chat file hand-off", () => {
  test("the composer holding the hand-off id takes the files, once", () => {
    const files = [file("a.txt"), file("b.txt")];
    const id = handOffNewChatFiles(files);
    expect(takeHandedOffNewChatFiles(id).map((f) => f.name)).toEqual(["a.txt", "b.txt"]);
    expect(takeHandedOffNewChatFiles(id)).toEqual([]);
  });

  test("a different id gets nothing and drops the stale hand-off", () => {
    const id = handOffNewChatFiles([file("a.txt")]);
    expect(takeHandedOffNewChatFiles("other")).toEqual([]);
    expect(takeHandedOffNewChatFiles(id)).toEqual([]);
  });

  test("a newer hand-off replaces an older one", () => {
    const older = handOffNewChatFiles([file("old.txt")]);
    const newer = handOffNewChatFiles([file("new.txt")]);
    expect(takeHandedOffNewChatFiles(newer).map((f) => f.name)).toEqual(["new.txt"]);
    expect(takeHandedOffNewChatFiles(older)).toEqual([]);
  });
});
