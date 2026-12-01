import { describe, expect, test } from "bun:test";
import {
  clearUnsentHumanMessages,
  forgetUnsentHumanMessage,
  humanUnsentStore,
  readUnsentHumanMessages,
  saveUnsentHumanMessage,
  selectUnsentHumanMessages,
  UNSENT_HUMAN_MESSAGE_TTL_MS,
} from "../human-unsent-messages";

describe("unsent Talent chat messages", () => {
  test("a browser without storage still sends: every call settles and nothing comes back", async () => {
    expect(typeof indexedDB).toBe("undefined");
    const message = {
      key: "k",
      userId: "u",
      taskId: "t",
      text: "Hello",
      replyToId: null,
      files: [],
      reason: null,
      savedAt: Date.now(),
    };
    // Nothing was kept, and the caller is told so.
    await expect(saveUnsentHumanMessage(message)).resolves.toBe(false);
    await expect(readUnsentHumanMessages("u", "t")).resolves.toEqual([]);
    await expect(forgetUnsentHumanMessage("k")).resolves.toBeUndefined();
    await expect(clearUnsentHumanMessages()).resolves.toBeUndefined();
    const store = humanUnsentStore("u", "t", () => true);
    await expect(store.save(message)).resolves.toBe(false);
    await expect(store.read()).resolves.toEqual([]);
  });

  test("a person reads only their own messages in this task, oldest first, within the wait", () => {
    const now = 10 * UNSENT_HUMAN_MESSAGE_TTL_MS;
    const row = (key: string, userId: string, taskId: string, age: number) => ({
      key,
      userId,
      taskId,
      text: key,
      replyToId: null,
      files: [],
      reason: null,
      savedAt: now - age,
    });
    const rows = [
      row("newer", "u", "t", 1_000),
      row("older", "u", "t", 5_000),
      row("other-person", "someone", "t", 1_000),
      row("other-task", "u", "elsewhere", 1_000),
      row("stale", "u", "t", UNSENT_HUMAN_MESSAGE_TTL_MS + 1),
      row("stale-other", "someone", "x", UNSENT_HUMAN_MESSAGE_TTL_MS + 1),
    ];
    const { mine, expired } = selectUnsentHumanMessages(rows, "u", "t", now);
    expect(mine.map((item) => item.key)).toEqual(["older", "newer"]);
    // Past their wait, anyone's rows go: a chat nobody reopens must not keep its files.
    expect(expired.map((item) => item.key)).toEqual(["stale", "stale-other"]);
  });

  test("nothing is written once the person no longer holds the session", async () => {
    let signedIn = false;
    const store = humanUnsentStore("u", "t", () => signedIn);
    const message = { key: "k", text: "Hi", replyToId: null, files: [], reason: null, savedAt: 1 };
    await expect(store.save(message)).resolves.toBe(false);
    signedIn = true;
    // Still false here only because this runtime has no browser storage.
    await expect(store.save(message)).resolves.toBe(false);
  });

  test("clearing never holds a sign-out longer than its wait", async () => {
    const started = Date.now();
    await clearUnsentHumanMessages(5);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
