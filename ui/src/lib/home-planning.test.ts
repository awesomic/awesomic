import { expect, test } from "bun:test";
import { planningBadge } from "./home-planning";

const waiting = { state: "waiting" as const, answered: 2, asked: 3 };

test("a waiting card shows the worker's sentence and how far the questions have gone", () => {
  expect(planningBadge({ planning: waiting, attentionReason: "Waiting for your answers" })).toEqual({
    state: "waiting",
    label: "Waiting for your answers",
    progress: "2 of 3 questions answered",
  });
  expect(
    planningBadge({ planning: { ...waiting, answered: 0, asked: 1 }, attentionReason: "Waiting for your answers" })
      ?.progress,
  ).toBe("0 of 1 question answered");
});

test("a ready card and a plan that asked nothing carry no question count", () => {
  expect(planningBadge({ planning: { ...waiting, state: "ready" }, attentionReason: "Ready to build" })).toEqual({
    state: "ready",
    label: "Ready to build",
    progress: null,
  });
  expect(planningBadge({ planning: { ...waiting, answered: 0, asked: 0 }, attentionReason: "x" })?.progress).toBeNull();
});

test("no planning, or no sentence from the worker, is no planning badge", () => {
  expect(planningBadge({ planning: null, attentionReason: "Waiting for your answers" })).toBeNull();
  expect(planningBadge({ planning: waiting, attentionReason: null })).toBeNull();
});
