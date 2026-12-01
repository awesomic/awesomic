import { describe, expect, it } from "bun:test";
import { renderToString } from "react-dom/server";
import { QuestionCard } from "../QuestionCard";

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;

describe("QuestionCard", () => {
  it("renders single-choice options with a submit action", () => {
    const html = renderToString(
      <QuestionCard
        sessionId="s1"
        question={{
          type: "agent_question",
          questionId: "q1",
          header: "Stack",
          question: "Which stack?",
          options: [
            { id: "react", label: "React", description: "Use React." },
            { id: "html", label: "HTML", description: "Use static HTML." },
          ],
          multiSelect: false,
          allowFreeText: false,
          status: "pending",
        }}
      />,
    );

    expect(html).toContain("Which stack?");
    expect(html).toContain("React");
    expect(html).toContain("HTML");
    expect(html).toContain("Submit");
  });

  it("renders multi-select questions with a custom reply field", () => {
    const html = renderToString(
      <QuestionCard
        sessionId="s1"
        question={{
          type: "agent_question",
          questionId: "q2",
          header: "Features",
          question: "Which features?",
          options: [
            { id: "seo", label: "SEO", description: "Add SEO." },
            { id: "forms", label: "Forms", description: "Add forms." },
          ],
          multiSelect: true,
          allowFreeText: true,
          status: "pending",
        }}
      />,
    );

    expect(html).toContain("Which features?");
    expect(html).toContain("textarea");
    expect(html).toContain("Custom reply or extra details");
  });

  it("renders an answered state without a submit action", () => {
    const html = renderToString(
      <QuestionCard
        sessionId="s1"
        question={{
          type: "agent_question",
          questionId: "q3",
          header: "Tone",
          question: "Which tone?",
          options: [{ id: "direct", label: "Direct", description: "Use direct copy." }],
          multiSelect: false,
          allowFreeText: true,
          status: "pending",
        }}
        answer={{
          type: "agent_answer",
          questionId: "q3",
          selectedOptionIds: ["direct"],
          selectedOptions: [{ id: "direct", label: "Direct", description: "Use direct copy." }],
          freeText: "Keep it terse.",
          text: "Direct\n\nKeep it terse.",
        }}
      />,
    );

    expect(html).toContain("answered");
    expect(html).toContain("Keep it terse.");
    expect(html).not.toContain("Submit");
  });

  it("renders a multiline server-owned check-in without monetary copy", () => {
    const html = renderToString(
      <QuestionCard
        sessionId="s1"
        question={{
          type: "agent_question",
          questionId: "q-checkin",
          header: "Paused to check in",
          question: "This task has been running for a while. Keep going?\nProgress: 2 completed · 1 pending",
          options: [
            { id: "continue", label: "Continue", description: "Resume from the current workspace state." },
            {
              id: "wrap_up",
              label: "Wrap up with what's done",
              description: "Stop here and keep the completed work.",
            },
          ],
          multiSelect: false,
          allowFreeText: false,
          status: "pending",
        }}
      />,
    );

    expect(html).toContain("whitespace-pre-line");
    expect(html).toContain("Progress: 2 completed · 1 pending");
    expect(html).toContain("Continue");
    expect(html).toContain("Wrap up with what&#x27;s done");
    expect(html).not.toMatch(/\$|USD|budget/);
  });
});
