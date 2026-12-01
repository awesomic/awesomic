import { afterEach, beforeEach, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BriefPlan, PlannerDecision } from "../../../api/brief-planner";
import type { BriefPlannerController } from "../../../hooks/use-brief-planner";
import { usePlannerViewStore } from "../../../stores/planner-view-store";
import { PlannerThread } from "../PlannerThread";
import { StraightToBuildNote } from "../StraightToBuildNote";

/** The planner's message in the chat (#4710): planning line, brief, straight-to-build and the failure state. */

const DECISION: PlannerDecision = {
  outcome: "questions",
  taskType: "landing_page",
  taskTypeLabel: "Landing page",
  latencyMs: 1_900,
  questionsAsked: 1,
  planSteps: ["Draft the copy from your goal", "Design it, desktop and mobile"],
};

function plan(overrides: Partial<BriefPlan> = {}): BriefPlan {
  return {
    taskId: "task-1",
    status: "ready",
    prompt: "I need a landing page",
    modelId: null,
    deliverable: "landing_page",
    templateTitle: null,
    summary: "A landing page for a bakery.",
    outcome: null,
    brand: null,
    plannerError: null,
    plannerFailure: null,
    buildMessageId: null,
    planner: DECISION,
    maxRounds: 2,
    rounds: [
      {
        questions: [
          {
            id: "q1",
            topic: "goal",
            header: "Goal",
            text: "What should a visitor do?",
            kind: "choice",
            options: [{ id: "book", label: "Book a call" }],
            allowOther: true,
            layer: "base",
          },
        ],
        answers: [{ questionId: "q1", optionIds: ["book"] }],
        askedAt: "2026-11-12T10:00:00.000Z",
        answeredAt: "2026-11-12T10:01:00.000Z",
      },
    ],
    createdAt: "2026-11-12T10:00:00.000Z",
    updatedAt: "2026-11-12T10:01:00.000Z",
    readOnly: false,
    clientName: null,
    ...overrides,
  };
}

const calls: string[] = [];

function controller(overrides: Partial<BriefPlannerController> = {}): BriefPlannerController {
  return {
    plan: plan(),
    straightDecision: null,
    loading: false,
    busy: false,
    progress: null,
    error: null,
    plannerOff: false,
    buildFailed: false,
    answer: async () => true,
    adjust: async () => true,
    retryPlanning: async () => {
      calls.push("retry");
    },
    answerFromComposer: async () => undefined,
    notes: [],
    build: async (outcome) => {
      calls.push(`build:${outcome}`);
    },
    chooseSite: async () => undefined,
    confirmBrand: async () => undefined,
    retry: async () => {
      calls.push("retry-failed");
    },
    ...overrides,
  };
}

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    // Radix's Collapsible measures and animates; linkedom has neither.
    getComputedStyle: () => ({ animationName: "none", getPropertyValue: () => "" }),
    requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  });
  container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  calls.length = 0;
  usePlannerViewStore.setState({ skippedTaskId: null, adjustingTaskId: null });
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

function button(label: string): HTMLButtonElement {
  const found = Array.from(container?.querySelectorAll("button") ?? []).find(
    (element) => element.textContent?.trim() === label,
  );
  if (!found) throw new Error(`no button "${label}"`);
  return found as HTMLButtonElement;
}

test("Your brief shows the deliverable, the answers and the plan; nothing runs until Build it", async () => {
  await act(async () => root?.render(<PlannerThread controller={controller()} model="claude-opus-5-5" />));
  const text = container?.textContent ?? "";
  expect(text).toContain("Planned in 1.9s · 1 question");
  expect(text).toContain("Your brief");
  expect(text).toContain("Landing page");
  expect(text).toContain("Book a call");
  expect(text).toContain("Draft the copy from your goal");
  expect(text).toContain("Nothing runs until you choose.");
  expect(calls).toEqual([]);
  await act(async () => {
    button("Build it").click();
  });
  expect(calls).toEqual(["build:build"]);
});

test("Adjust answers hands the questions back to the card", async () => {
  await act(async () => root?.render(<PlannerThread controller={controller()} model="claude-opus-5-5" />));
  await act(async () => {
    button("Adjust answers").click();
  });
  expect(usePlannerViewStore.getState().adjustingTaskId).toBe("task-1");
  expect(container?.textContent).not.toContain("Your brief");
});

test("a failed plan says why and offers Try again and Build from my request; nothing builds on its own", async () => {
  const failed = controller({
    plan: plan({
      rounds: [],
      planner: { ...DECISION, outcome: "failed", questionsAsked: 0, planSteps: [] },
      plannerFailure: "provider_error",
      plannerError: "Planning stopped: the model could not be reached. Try again, or build from your request.",
    }),
  });
  await act(async () => root?.render(<PlannerThread controller={failed} model="claude-opus-5-5" />));
  const text = container?.textContent ?? "";
  expect(text).toContain("Planning didn't finish");
  expect(text).not.toContain("Planned in");
  expect(text).toContain("the model could not be reached");
  expect(text).not.toContain("Your brief");
  expect(calls).toEqual([]);
  await act(async () => {
    button("Try again").click();
  });
  expect(calls).toEqual(["retry"]);
  await act(async () => {
    button("Build from my request").click();
  });
  expect(calls).toEqual(["retry", "build:skip"]);
});

test("while the planner works, the line shows its thinking instead of the brief", async () => {
  const running = controller({ busy: true, progress: { thinking: "Checking what it already says.", writing: false } });
  await act(async () => root?.render(<PlannerThread controller={running} model="claude-opus-5-5" />));
  expect(container?.textContent).toContain("Reading your request");
  expect(container?.textContent).toContain("Checking what it already says.");
  expect(container?.textContent).not.toContain("Your brief");
});

test("Skip questions shows the brief built from the request as written, and Build it skips", async () => {
  usePlannerViewStore.setState({ skippedTaskId: "task-1" });
  const planning = controller({
    plan: plan({ status: "planning", rounds: plan().rounds.map((round) => ({ ...round, answers: [] })) }),
  });
  await act(async () => root?.render(<PlannerThread controller={planning} model="claude-opus-5-5" />));
  expect(container?.textContent).toContain("questions skipped");
  expect(container?.textContent).toContain("I'll build from your request as written");
  await act(async () => {
    button("Build it").click();
  });
  expect(calls).toEqual(["build:skip"]);
});

test("a request sent straight to build shows the planning line and the plan it follows, folded", async () => {
  await act(async () =>
    root?.render(
      <StraightToBuildNote
        decision={{ ...DECISION, outcome: "complete", questionsAsked: 0, taskTypeLabel: "Pitch deck or presentation" }}
      />,
    ),
  );
  const text = container?.textContent ?? "";
  expect(text).toContain("Planned in 1.9s · no questions");
  expect(text).toContain("Pitch deck or presentation");
  expect(text).toContain("Your request has everything I need, so I'm starting right away.");
  expect(text).toContain("See the plan I'm following");
});

test("an error offers its way forward: Build it again after a failed build, Try again otherwise", async () => {
  const failedBuild = controller({ error: "The build could not be started.", buildFailed: true });
  await act(async () => root?.render(<PlannerThread controller={failedBuild} model="claude-opus-5-5" />));
  expect(container?.textContent).toContain("The build could not be started.");
  await act(async () => {
    button("Build it again").click();
  });
  expect(calls).toEqual(["retry-failed"]);

  const failedAnswer = controller({ error: "This round is no longer the current one", buildFailed: false });
  await act(async () => root?.render(<PlannerThread controller={failedAnswer} model="claude-opus-5-5" />));
  await act(async () => {
    button("Try again").click();
  });
  expect(calls).toEqual(["retry-failed", "retry-failed"]);
});

test("answers that repeat a header and answer across rounds each keep their own line", async () => {
  const round = plan().rounds[0];
  if (!round) throw new Error("fixture has a round");
  const again = controller({
    plan: plan({ status: "planning", rounds: [round, round, { ...round, answers: [], answeredAt: null }] }),
  });
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    await act(async () => root?.render(<PlannerThread controller={again} model="claude-opus-5-5" />));
  } finally {
    console.error = original;
  }
  expect((container?.textContent ?? "").split("Goal: Book a call").length - 1).toBe(2);
  expect(errors.filter((args) => String(args).includes("same key"))).toEqual([]);
});

test("a planner switched off mid-plan says so, asks nothing more, and sends the request as written on a click", async () => {
  await act(async () =>
    root?.render(<PlannerThread controller={controller({ plannerOff: true })} model="claude-opus-5-5" />),
  );
  const text = container?.textContent ?? "";
  expect(text).toContain("The planner was switched off");
  expect(text).not.toContain("Your brief");
  expect(calls).toEqual([]);
  await act(async () => {
    button("Send my request").click();
  });
  expect(calls).toEqual(["build:skip"]);
});

test("the talent brought into the chat reads the client's plan under the client's name, with nothing to act on", async () => {
  for (const status of ["planning", "ready"] as const) {
    await act(async () =>
      root?.render(
        <PlannerThread
          controller={controller({ plan: plan({ status, readOnly: true, clientName: "Maya Chen" }) })}
          model="claude-opus-5-5"
        />,
      ),
    );
    const text = container?.textContent ?? "";
    expect(text).toContain("I need a landing page");
    expect(text).toContain("Maya Chen");
    expect(text).not.toContain("You");
    expect(text).toContain("Prompt the Agent below to pick it up.");
    expect(container?.querySelectorAll("button").length ?? 0).toBe(0);
  }
});
