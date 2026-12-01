import { afterEach, beforeEach, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BriefMessagePayload, BriefPlan, BriefQuestion } from "../../../api/brief-planner";
import { PlannerBriefCard } from "../PlannerBriefCard";
import { PlannerQuestionCard } from "../PlannerQuestionCard";
import { YourBriefSummary } from "../YourBriefSummary";

/** "Pick for me" colours (#4879): the planner's proposed palette shows as swatches on the card and in the brief. */

const PALETTE = "Pick for me: sage #9CAF88, cream #F5F0E1, clay #C26A4A";

const colors: BriefQuestion = {
  id: "q1",
  topic: "colors",
  header: "Colours",
  text: "Any colours you'd like to use or avoid?",
  kind: "choice",
  options: [
    { id: "a", label: PALETTE },
    { id: "b", label: "Warm and earthy" },
  ],
  allowOther: true,
  layer: "task_type",
};

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Element: window.Element });
  container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

function swatches(): string[] {
  const list = container?.querySelector('[aria-label="Proposed colours"]');
  return Array.from(list?.querySelectorAll("[title]") ?? []).map((item) => item.getAttribute("title") ?? "");
}

test("the colours card shows the Pick for me palette as swatches, and a plain direction shows none", async () => {
  await act(async () =>
    root?.render(
      <PlannerQuestionCard
        items={[{ round: 2, question: colors }]}
        initial={{}}
        taskTypeLabel="Landing page"
        busy={false}
        onDone={() => {}}
        onSkip={() => {}}
      />,
    ),
  );
  // The palette reads as its colours' names, the hex codes as swatches.
  expect(container?.textContent).toContain("Pick for me: sage, cream, clay");
  expect(container?.textContent).not.toContain("#9CAF88");
  expect(swatches()).toEqual(["#9caf88", "#f5f0e1", "#c26a4a"]);
  expect(container?.querySelectorAll('[aria-label="Proposed colours"]')).toHaveLength(1);
  // Valid nesting inside the option button: spans only, no list elements.
  expect(container?.querySelectorAll("button ul, button li")).toHaveLength(0);
});

test("the card the rules shape when another option was recommended: the palette first, recommended, with swatches", async () => {
  // What the worker serves after a model recommended "Black and white": the palette stays first.
  const card: BriefQuestion = {
    ...colors,
    options: [
      { id: "a", label: PALETTE },
      { id: "b", label: "Warm and earthy" },
      { id: "c", label: "Black and white" },
    ],
  };
  await act(async () =>
    root?.render(
      <PlannerQuestionCard
        items={[{ round: 2, question: card }]}
        initial={{}}
        taskTypeLabel="Landing page"
        busy={false}
        onDone={() => {}}
        onSkip={() => {}}
      />,
    ),
  );
  const options = Array.from(container?.querySelectorAll("button[aria-pressed]") ?? []);
  expect(options[0]?.textContent).toContain("Pick for me: sage, cream, clay");
  expect(options[0]?.textContent).toContain("Recommended");
  expect(options[0]?.querySelectorAll("[title]")).toHaveLength(3);
  expect(options[2]?.textContent).toContain("Black and white");
});

test("a palette-only colours card shows the palette and the person's own answer, nothing else", async () => {
  const card: BriefQuestion = { ...colors, options: [{ id: "a", label: PALETTE }] };
  await act(async () =>
    root?.render(
      <PlannerQuestionCard
        items={[{ round: 2, question: card }]}
        initial={{}}
        taskTypeLabel="Landing page"
        busy={false}
        onDone={() => {}}
        onSkip={() => {}}
      />,
    ),
  );
  const options = Array.from(container?.querySelectorAll("button[aria-pressed]") ?? []);
  expect(options).toHaveLength(1);
  expect(options[0]?.textContent).toContain("Pick for me: sage, cream, clay");
  expect(container?.querySelector('input[placeholder="Or type your own answer"]')).not.toBeNull();
});

test("the brief that chose Pick for me keeps the palette, with its swatches", async () => {
  const brief: BriefMessagePayload = {
    deliverable: "landing_page",
    summary: "A landing page for Sunny Side Farm",
    outcome: "build",
    rounds: [{ questions: [colors], answers: [{ questionId: "q1", optionIds: ["a"] }] }],
  };
  await act(async () => root?.render(<YourBriefSummary brief={brief} />));
  await act(async () => {
    (container?.querySelector("button") as HTMLButtonElement).click();
  });
  expect(container?.textContent).toContain("Colours: Studio's pick: sage, cream, clay");
  expect(swatches()).toEqual(["#9caf88", "#f5f0e1", "#c26a4a"]);
});

test("the ready brief card shows the studio's pick with its swatches, not the raw option", async () => {
  const plan = {
    taskId: "t",
    prompt: "A landing page",
    status: "ready",
    deliverable: "landing_page",
    summary: null,
    rounds: [{ questions: [colors], answers: [{ questionId: "q1", optionIds: ["a"], text: "but no green" }] }],
    brand: null,
    templateTitle: null,
    planner: null,
    plannerFailure: null,
  } as unknown as BriefPlan;
  await act(async () =>
    root?.render(<PlannerBriefCard plan={plan} skipped={false} busy={false} onBuild={() => {}} onAdjust={() => {}} />),
  );
  expect(container?.textContent).toContain("Studio's pick: sage, cream, clay, but no green");
  expect(container?.textContent).not.toContain("Pick for me:");
  expect(swatches()).toEqual(["#9caf88", "#f5f0e1", "#c26a4a"]);
});

test("typed 'Pick for me' words are the person's own answer, never the studio's pick", async () => {
  const brief: BriefMessagePayload = {
    deliverable: "landing_page",
    summary: null,
    outcome: "build",
    rounds: [{ questions: [colors], answers: [{ questionId: "q1", text: PALETTE }] }],
  };
  await act(async () => root?.render(<YourBriefSummary brief={brief} />));
  await act(async () => {
    (container?.querySelector("button") as HTMLButtonElement).click();
  });
  expect(container?.textContent).toContain(`Colours: ${PALETTE}`);
  expect(swatches()).toEqual([]);
});
