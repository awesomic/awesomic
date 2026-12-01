import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { hasAnsweredTaskPushPrompt, rememberTaskPushPromptAnswer } from "../task-push-prompt-dismissal";

const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

function stubStorage(store: Map<string, string>): void {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    },
  });
}

beforeEach(() => stubStorage(new Map()));

afterEach(() => {
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
});

describe("task push prompt answer", () => {
  test("is unanswered until the user answers", () => {
    expect(hasAnsweredTaskPushPrompt("user-a")).toBe(false);
  });

  test("remembers the answer for that user with no expiry and leaves other users unanswered", () => {
    rememberTaskPushPromptAnswer("user-a");
    expect(hasAnsweredTaskPushPrompt("user-a")).toBe(true);
    expect(hasAnsweredTaskPushPrompt("user-b")).toBe(false);
  });

  test("stores each user once", () => {
    const store = new Map<string, string>();
    stubStorage(store);
    rememberTaskPushPromptAnswer("user-a");
    rememberTaskPushPromptAnswer("user-a");
    rememberTaskPushPromptAnswer("user-b");
    expect(JSON.parse([...store.values()][0] ?? "[]")).toEqual(["user-a", "user-b"]);
  });

  test("tolerates corrupt or unavailable storage", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: () => "{not json",
        setItem: () => {
          throw new Error("quota");
        },
      },
    });
    expect(hasAnsweredTaskPushPrompt("user-a")).toBe(false);
    expect(() => rememberTaskPushPromptAnswer("user-a")).not.toThrow();
  });
});
