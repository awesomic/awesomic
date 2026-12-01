import { expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import {
  notSentCopy,
  PlannerNotSentNotice,
  plannerNotSentReason,
  plannerNotSentShown,
} from "../planner-not-sent-notice";

test("a Planner task still being written says talents can't see it until it is sent", () => {
  expect(notSentCopy({ kind: "planning" })).toEqual({
    title: "Not sent to matching yet",
    body: "Talents can't see your task until you send it. Finish these two steps to send it.",
  });
});

test("a held Planner task names what it waits for", () => {
  expect(notSentCopy({ kind: "held", waitingFor: "trial" }).body).toBe(
    "On hold until your 48h trial starts. Then it goes to matching right away.",
  );
  expect(notSentCopy({ kind: "held", waitingFor: "plan" }).body).toBe(
    "On hold until you choose a plan. Then it goes to matching right away.",
  );
});

test("the notice is a status line with its title and body", () => {
  const html = renderToString(<PlannerNotSentNotice reason={{ kind: "held", waitingFor: "trial" }} />);
  expect(html).toContain('role="status"');
  expect(html).toContain("Not sent to matching yet.");
  expect(html).toContain("On hold until your 48h trial starts.");
});

test("the Planner shows the line only above an open question, never mid-send or after an unknown send", () => {
  const open = { hasType: true, sending: false, sendFailed: false };
  expect(plannerNotSentShown({ ...open, step: "type" })).toBe(true);
  expect(plannerNotSentShown({ ...open, step: "description" })).toBe(true);
  // Preparing has no question yet; a description whose type left the catalog renders none either.
  expect(plannerNotSentShown({ ...open, step: "preparing" })).toBe(false);
  expect(plannerNotSentShown({ ...open, step: "description", hasType: false })).toBe(false);
  // In flight, or ended with the page still open: the task may already be with matching.
  expect(plannerNotSentShown({ ...open, step: "description", sending: true })).toBe(false);
  expect(plannerNotSentShown({ ...open, step: "description", sendFailed: true })).toBe(false);
});

test("the last step that saves instead of sending says so, matching the footer below it", () => {
  const free = { type: { requires: null }, startsOnHold: false };
  // Nothing locks the task: finishing sends it.
  expect(plannerNotSentReason({ ...free, step: "description" })).toEqual({ kind: "planning" });
  // Would start On hold (#5177): the task is saved, whatever the hold's reason.
  expect(plannerNotSentReason({ ...free, step: "description", startsOnHold: true })).toEqual({
    kind: "saving",
    waitingFor: "hold",
  });
  // A type a trial or plan unlocks is saved first, whatever the hold answer.
  expect(plannerNotSentReason({ step: "description", type: { requires: "trial" }, startsOnHold: true })).toEqual({
    kind: "saving",
    waitingFor: "trial",
  });
  expect(plannerNotSentReason({ step: "description", type: { requires: "plan" }, startsOnHold: false })).toEqual({
    kind: "saving",
    waitingFor: "plan",
  });
  // Before the type is chosen there is nothing to save yet.
  expect(plannerNotSentReason({ ...free, step: "type", startsOnHold: true })).toEqual({ kind: "planning" });
});

test("the saving line never says the task will be sent", () => {
  expect(notSentCopy({ kind: "saving", waitingFor: "hold" }).body).toBe("Finish this step to save it.");
  expect(notSentCopy({ kind: "saving", waitingFor: "trial" }).body).toBe(
    "Finish this step to save it. It goes to matching once your 48h trial starts.",
  );
  expect(notSentCopy({ kind: "saving", waitingFor: "plan" }).body).toBe(
    "Finish this step to save it. It goes to matching once you choose a plan.",
  );
});

test("the On hold line names no remedy: the same code is a full plan or a zero pay-as-you-go balance", () => {
  const body = notSentCopy({ kind: "saving", waitingFor: "hold" }).body.toLowerCase();
  for (const remedy of ["slot", "balance", "top up", "upgrade", "plan"]) expect(body).not.toContain(remedy);
});
