import { describe, expect, test } from "bun:test";
import {
  consumeNewTaskPromptFocusRequest,
  dispatchNewTaskModelPick,
  dispatchNewTaskPromptFill,
  dispatchNewTaskPromptFocus,
  fillAndFocusNewTaskPrompt,
  NEW_TASK_MODEL_PICK_EVENT,
  NEW_TASK_PROMPT_FILL_EVENT,
  NEW_TASK_PROMPT_FOCUS_EVENT,
  readNewTaskModelPick,
  readNewTaskPromptFillText,
  requestNewTaskPromptFocus,
} from "../new-task-prompt-events";

describe("new task prompt events", () => {
  test("dispatchNewTaskPromptFill carries the prompt text", () => {
    const target = new EventTarget();
    let received: string | null = null;
    target.addEventListener(NEW_TASK_PROMPT_FILL_EVENT, (event) => {
      received = readNewTaskPromptFillText(event);
    });

    dispatchNewTaskPromptFill("Create a premium product page.", target);

    expect(received).toBe("Create a premium product page.");
  });

  test("dispatchNewTaskPromptFocus emits the focus event", () => {
    const target = new EventTarget();
    let called = false;
    target.addEventListener(NEW_TASK_PROMPT_FOCUS_EVENT, () => {
      called = true;
    });

    dispatchNewTaskPromptFocus(target);

    expect(called).toBe(true);
  });

  test("readNewTaskPromptFillText rejects malformed details", () => {
    expect(readNewTaskPromptFillText(new CustomEvent(NEW_TASK_PROMPT_FILL_EVENT, { detail: {} }))).toBe(null);
    expect(readNewTaskPromptFillText(new Event(NEW_TASK_PROMPT_FILL_EVENT))).toBe(null);
  });

  test("dispatchNewTaskModelPick carries the provider and model", () => {
    const target = new EventTarget();
    let received = null;
    target.addEventListener(NEW_TASK_MODEL_PICK_EVENT, (event) => {
      received = readNewTaskModelPick(event);
    });

    dispatchNewTaskModelPick({ provider: "claude", model: "claude-fable-5" }, target);

    expect(received).toEqual({ provider: "claude", model: "claude-fable-5" });
  });

  test("readNewTaskModelPick rejects incomplete details", () => {
    expect(
      readNewTaskModelPick(new CustomEvent(NEW_TASK_MODEL_PICK_EVENT, { detail: { provider: "claude" } })),
    ).toBeNull();
    expect(
      readNewTaskModelPick(new CustomEvent(NEW_TASK_MODEL_PICK_EVENT, { detail: { provider: "", model: "x" } })),
    ).toBeNull();
  });

  test("fillAndFocusNewTaskPrompt fills first, then focuses after the fill renders", async () => {
    const target = new EventTarget();
    const seen: string[] = [];
    target.addEventListener(NEW_TASK_PROMPT_FILL_EVENT, (event) =>
      seen.push(`fill:${readNewTaskPromptFillText(event)}`),
    );
    target.addEventListener(NEW_TASK_PROMPT_FOCUS_EVENT, () => seen.push("focus"));

    fillAndFocusNewTaskPrompt("Pitch deck", target);
    expect(seen).toEqual(["fill:Pitch deck"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen).toEqual(["fill:Pitch deck", "focus"]);
  });
});

describe("new task prompt focus request", () => {
  test("is claimed once, by the page that mounts after the request", () => {
    requestNewTaskPromptFocus(1_000, null);
    expect(consumeNewTaskPromptFocusRequest(1_500)).toBe(true);
    expect(consumeNewTaskPromptFocusRequest(1_600)).toBe(false);
  });

  test("is dropped when nobody claims it in time, so a later mount does not steal focus", () => {
    requestNewTaskPromptFocus(1_000, null);
    expect(consumeNewTaskPromptFocusRequest(20_000)).toBe(false);
  });

  test("is absent when nothing asked", () => {
    expect(consumeNewTaskPromptFocusRequest(1_000)).toBe(false);
  });
});
