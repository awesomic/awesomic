import { afterEach, beforeEach, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BriefMessagePayload } from "../../../api/brief-planner";
import { YourBriefSummary } from "../YourBriefSummary";

const goal = (id: string) => ({
  id,
  topic: "goal",
  header: "Main goal",
  text: "What should the page do?",
  kind: "choice" as const,
  options: [
    { id: "sell", label: "Sell something" },
    { id: "signups", label: "Get signups" },
  ],
  allowOther: true,
});

const brief: BriefMessagePayload = {
  deliverable: "landing_page",
  summary: "A landing page that sells the bakery's cakes",
  outcome: "build",
  rounds: [
    { questions: [goal("q1")], answers: [{ questionId: "q1", optionIds: ["sell"] }] },
    // The same topic, asked again in the next round.
    { questions: [goal("q1")], answers: [{ questionId: "q1", optionIds: ["signups"], text: "Weekend orders" }] },
  ],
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

test("Your brief shows the summary, and opens to one line per answered round, a repeated topic included", async () => {
  await act(async () => root?.render(<YourBriefSummary brief={brief} />));
  expect(container?.textContent).toContain("Your brief");
  expect(container?.textContent).toContain("A landing page that sells the bakery's cakes");
  expect(container?.querySelectorAll("li")).toHaveLength(0);

  const toggle = container?.querySelector("button") as HTMLButtonElement;
  expect(toggle.textContent).toBe("Show questions");
  await act(async () => {
    toggle.click();
  });

  const lines = Array.from(container?.querySelectorAll("li") ?? []).map((line) => line.textContent);
  expect(lines).toEqual(["Main goal: Sell something", "Main goal: Get signups, Weekend orders"]);
  expect(toggle.textContent).toBe("Hide questions");
});
