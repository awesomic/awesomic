/**
 * A pending question on a chat whose standing reasoning tier its model no
 * longer runs (Medium on GLM 5.3, #2988). The answer resumes a turn that was
 * already admitted, so it never carries a tier of its own. The refusal names
 * the tiers the model runs and offers Stop: once the agent is stopped the
 * composer opens, and the tier picked there goes through admission with the
 * message like every other turn.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QuestionCard } from "../QuestionCard";

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
let root: Root | null = null;

function setGlobals(values: Record<string, unknown>) {
  for (const [key, value] of Object.entries(values)) {
    if (!savedGlobals.has(key)) savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
}

function mount(): HTMLElement {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  setGlobals({
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLFormElement: window.HTMLFormElement,
    MutationObserver:
      window.MutationObserver ??
      class {
        observe() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      },
    CustomEvent: window.CustomEvent,
    // The API client reads the session token from storage.
    localStorage: { getItem: () => null, setItem() {}, removeItem() {}, clear() {}, key: () => null, length: 0 },
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  act(() =>
    root?.render(
      <QuestionCard
        sessionId="s1"
        question={{
          type: "agent_question",
          questionId: "q1",
          header: "Budget",
          question: "Keep going?",
          options: [{ id: "continue", label: "Continue", description: "Keep working." }],
          multiSelect: false,
          allowFreeText: false,
          status: "pending",
        }}
      />,
    ),
  );
  return container;
}

async function flush() {
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function click(element: Element | undefined | null) {
  if (!element) throw new Error("missing element");
  act(() => element.dispatchEvent(new window.Event("click", { bubbles: true })));
}

function button(container: HTMLElement, text: string) {
  return [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === text);
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  for (const [key, descriptor] of savedGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
  savedGlobals.clear();
});

describe("QuestionCard reasoning tier refusal (#2988)", () => {
  test("a refused standing Medium names GLM 5.3's tiers, offers Stop, and never re-sends the answer with a tier", async () => {
    const requests: { url: string; body: Record<string, unknown> }[] = [];
    const responses = [
      {
        status: 400,
        body: {
          error: "ValidationError",
          code: "VALIDATION_ERROR",
          message: "reasoning_effort is not supported for this model",
          statusCode: 400,
          reasoning_effort_choices: ["low", "high", "xhigh"],
        },
      },
      { status: 200, body: { ok: true, interrupted: false, status: "interrupted" } },
    ];
    setGlobals({
      fetch: async (url: string, init?: RequestInit) => {
        requests.push({ url, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
        const next = responses.shift();
        if (!next) throw new Error("unexpected request");
        return {
          ok: next.status < 300,
          status: next.status,
          headers: new Headers(),
          json: async () => next.body,
          text: async () => JSON.stringify(next.body),
        } as unknown as Response;
      },
    });
    const container = mount();

    click(container.querySelector("[role='radio']"));
    click(button(container, "Submit"));
    await flush();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).not.toHaveProperty("reasoning_effort");
    const refusal = container.querySelector("[data-reasoning-tier-refusal]");
    expect(refusal?.textContent).toContain("Low, High, or Extra High");
    expect(refusal?.textContent).toContain("composer");
    // No tier is picked on the card: the answer is not a door that takes one.
    expect(button(container, "Low")).toBeUndefined();

    click(button(container, "Stop agent"));
    await flush();
    expect(requests).toHaveLength(2);
    expect(requests[1]?.url).toContain("/agent/sessions/s1/interrupt");
    expect(button(container, "Stop agent")).toBeUndefined();
    expect(container.querySelector("[data-reasoning-tier-refusal]")?.textContent).toContain("Agent stopped");
    expect(requests.some((entry) => "reasoning_effort" in entry.body)).toBe(false);
  });

  test("a Stop the server did not settle keeps the Stop action and says nothing stopped", async () => {
    // During a release overlap the interrupt returns 200 with the turn still
    // running; the composer stays locked, so the card must not send the
    // person there.
    const responses = [
      {
        status: 400,
        body: {
          error: "ValidationError",
          code: "VALIDATION_ERROR",
          message: "reasoning_effort is not supported for this model",
          statusCode: 400,
          reasoning_effort_choices: ["low"],
        },
      },
      { status: 200, body: { ok: true, interrupted: false, status: "running" } },
    ];
    setGlobals({
      fetch: async () => {
        const next = responses.shift();
        if (!next) throw new Error("unexpected request");
        return {
          ok: next.status < 300,
          status: next.status,
          headers: new Headers(),
          json: async () => next.body,
          text: async () => JSON.stringify(next.body),
        } as unknown as Response;
      },
    });
    const container = mount();

    click(container.querySelector("[role='radio']"));
    click(button(container, "Submit"));
    await flush();
    expect(container.querySelector("[data-reasoning-tier-refusal]")?.textContent).toContain(
      "choose Low in the composer",
    );

    click(button(container, "Stop agent"));
    await flush();
    expect(responses).toHaveLength(0);
    expect(button(container, "Stop agent")).toBeDefined();
    expect(container.querySelector("[data-reasoning-tier-refusal]")?.textContent).not.toContain("Agent stopped");
  });
});
