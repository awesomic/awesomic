import { afterEach, beforeEach, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BriefQuestion } from "../../../api/brief-planner";
import type { BriefSelection, CardQuestion } from "../../../lib/brief-planner/plan";
import { PlannerQuestionCard } from "../PlannerQuestionCard";

/** The question card (#4710): one question at a time, Back keeps answers, See the brief sends them all. */

function question(id: string, overrides: Partial<BriefQuestion> = {}): BriefQuestion {
  return {
    id,
    topic: "goal",
    header: "Goal",
    text: `Question ${id}?`,
    kind: "choice",
    options: [
      { id: `${id}-a`, label: `First ${id}` },
      { id: `${id}-b`, label: `Second ${id}` },
    ],
    allowOther: true,
    layer: "base",
    ...overrides,
  };
}

const ITEMS: CardQuestion[] = [
  { round: 1, question: question("q1") },
  { round: 1, question: question("q2", { topic: "reference", layer: "task_type" }) },
  { round: 1, question: question("q3", { topic: "website", kind: "url" }) },
];

let root: Root | null = null;
let container: HTMLElement | null = null;
let done: Array<Record<string, BriefSelection>> = [];
let skipped = 0;

beforeEach(() => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Element: window.Element });
  container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  done = [];
  skipped = 0;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

async function render(initial: Record<string, BriefSelection> = {}): Promise<void> {
  await act(async () =>
    root?.render(
      <PlannerQuestionCard
        items={ITEMS}
        initial={initial}
        taskTypeLabel="Landing page"
        busy={false}
        onDone={(selections) => done.push(selections)}
        onSkip={() => {
          skipped += 1;
        }}
      />,
    ),
  );
}

function button(label: string): HTMLButtonElement {
  const found = Array.from(container?.querySelectorAll("button") ?? []).find((element) =>
    element.textContent?.includes(label),
  );
  if (!found) throw new Error(`no button "${label}"`);
  return found as HTMLButtonElement;
}

async function click(label: string): Promise<void> {
  await act(async () => {
    button(label).click();
  });
}

test("shows one question at a time with its step, its layer and the recommended option first", async () => {
  await render();
  expect(container?.textContent).toContain("Question q1?");
  expect(container?.textContent).not.toContain("Question q2?");
  expect(container?.textContent).toContain("1 of 3");
  expect(container?.textContent).toContain("base");
  expect(button("First q1").textContent).toContain("Recommended");
  expect(button("Second q1").textContent).not.toContain("Recommended");
  // Skip questions is always there.
  expect(button("Skip questions")).toBeTruthy();

  await click("First q1");
  expect(container?.textContent).toContain("Question q2?");
  expect(container?.textContent).toContain("2 of 3");
  expect(container?.textContent).toContain("Landing page playbook");
});

test("Back keeps the answers, and See the brief sends every one of them", async () => {
  await render();
  await click("Second q1");
  await click("First q2");
  await click("Back");
  expect(container?.textContent).toContain("Question q2?");
  expect(button("First q2").getAttribute("aria-pressed")).toBe("true");
  await click("Back");
  expect(button("Second q1").getAttribute("aria-pressed")).toBe("true");
  await click("Next");
  await click("Next");
  // The URL question keeps its URL card: the website one offers "no website yet".
  expect(container?.textContent).toContain("Question q3?");
  expect(container?.querySelector("input")?.getAttribute("placeholder")).toBe("Or paste a link");
  await click("I don't have a website yet");
  expect(done).toEqual([
    {
      "1:q1": { optionIds: ["q1-b"] },
      "1:q2": { optionIds: ["q2-a"] },
      "1:q3": { text: "I don't have a website yet" },
    },
  ]);
});

test("Adjust answers reopens the card with the answers kept", async () => {
  await render({ "1:q1": { optionIds: ["q1-a"] } });
  expect(button("First q1").getAttribute("aria-pressed")).toBe("true");
  expect(button("Next").disabled).toBe(false);
});

test("Skip questions leaves the card at once", async () => {
  await render();
  await click("Skip questions");
  expect(skipped).toBe(1);
  expect(done).toEqual([]);
});

/** The client basics (#4876): the name with "No name yet", and about the business with hints. */
const NAME = question("n1", {
  topic: "name",
  header: "Name",
  text: "What's your company, business or idea called?",
  kind: "text",
  options: [{ id: "no_name", label: "No name yet" }],
});
const ABOUT = question("a1", {
  topic: "about_business",
  header: "About",
  text: "Tell us a bit more about it.",
  kind: "open_text",
  options: [],
  hints: ["How it started", "Where you serve or deliver"],
});

async function renderBasics(siteSummary: string | null = null, siteName: string | null = null): Promise<void> {
  await act(async () =>
    root?.render(
      <PlannerQuestionCard
        items={[
          { round: 1, question: NAME },
          { round: 1, question: ABOUT },
        ]}
        initial={{}}
        taskTypeLabel="Landing page"
        busy={false}
        siteSummary={siteSummary}
        siteName={siteName}
        onDone={(selections) => done.push(selections)}
        onSkip={() => {
          skipped += 1;
        }}
      />,
    ),
  );
}

/** linkedom makes React fall back to its focus-and-keyup input polyfill (as in the QR login tests). */
async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  let proto = Object.getPrototypeOf(element);
  while (proto && !Object.getOwnPropertyDescriptor(proto, "value")?.set) proto = Object.getPrototypeOf(proto);
  Object.assign(element, { attachEvent() {}, detachEvent() {} });
  // linkedom reports no type for an <input> without the attribute; React only tracks text inputs.
  if (element.tagName === "INPUT" && !element.getAttribute("type")) element.setAttribute("type", "text");
  await act(async () => {
    element.dispatchEvent(new window.Event("focusin", { bubbles: true }));
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
    element.dispatchEvent(new window.Event("input", { bubbles: true }));
    element.dispatchEvent(new window.Event("keyup", { bubbles: true }));
  });
}

test("the name card asks for the name first and offers No name yet, which is not a recommendation", async () => {
  await renderBasics();
  const input = container?.querySelector("input");
  expect(input?.getAttribute("placeholder")).toBe("Type the name");
  expect(button("No name yet").textContent).not.toContain("Recommended");
  // The input comes before the option.
  const html = container?.innerHTML ?? "";
  expect(html.indexOf("Type the name")).toBeLessThan(html.indexOf("No name yet"));
  await click("No name yet");
  expect(container?.textContent).toContain("Tell us a bit more about it.");
});

test("about the business is a large text box with its hints; Next keeps what it holds", async () => {
  await renderBasics();
  await click("No name yet");
  expect(container?.querySelector("textarea")).toBeTruthy();
  expect(container?.textContent).toContain("How it started");
  expect(container?.textContent).toContain("Where you serve or deliver");
  expect(button("See the brief").disabled).toBe(true);
  await type(container?.querySelector("textarea") as unknown as HTMLTextAreaElement, "A family farm in Campinas.");
  await click("See the brief");
  expect(done).toEqual([{ "1:n1": { optionIds: ["no_name"] }, "1:a1": { text: "A family farm in Campinas." } }]);
});

test("a typed name goes on with Next, without pressing Use", async () => {
  await renderBasics();
  await type(container?.querySelector("input") as unknown as HTMLInputElement, "Sunny Side Farm");
  await click("Next");
  expect(container?.textContent).toContain("Tell us a bit more about it.");
  await click("Back");
  expect(container?.querySelector("input")?.value).toBe("Sunny Side Farm");
});

test("when the site was read, the box starts from what it says and asks Anything to add?", async () => {
  await renderBasics("Free-range eggs delivered across São Paulo.");
  await click("No name yet");
  expect(container?.textContent).toContain("Anything to add?");
  // Kept as it is, the site's summary is the answer.
  expect(button("See the brief").disabled).toBe(false);
  await click("See the brief");
  expect(done[0]?.["1:a1"]).toEqual({ text: "Free-range eggs delivered across São Paulo." });
});

test("when the lookup found the site's name, the name field starts from it and Next confirms it", async () => {
  await renderBasics(null, "Sunny Side Farm");
  expect(button("Next").disabled).toBe(false);
  await click("Next");
  expect(container?.textContent).toContain("Tell us a bit more about it.");
  await type(container?.querySelector("textarea") as unknown as HTMLTextAreaElement, "A farm.");
  await click("See the brief");
  expect(done[0]?.["1:n1"]).toEqual({ text: "Sunny Side Farm" });
});

test("when the lookup found no name, the name card starts empty", async () => {
  await renderBasics(null, null);
  expect(button("Next").disabled).toBe(true);
  expect(button("Use").disabled).toBe(true);
});

test("after Back, Next keeps a chosen chip; words typed in this visit join it instead of replacing it", async () => {
  await render();
  await click("Second q1");
  await click("Back");
  // Nothing typed: the chip stays as it was.
  await click("Next");
  await click("Back");
  await click("Back");
  expect(button("Second q1").getAttribute("aria-pressed")).toBe("true");
  await type(container?.querySelector("input") as unknown as HTMLInputElement, "  and a note  ");
  await click("Next");
  await click("First q2");
  await click("I don't have a website yet");
  expect(done[0]?.["1:q1"]).toEqual({ optionIds: ["q1-b"], text: "and a note" });
});
