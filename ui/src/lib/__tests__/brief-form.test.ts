import { describe, expect, test } from "bun:test";
import type { HumanBriefForm } from "@/api/human-task";
import {
  briefFormDescription,
  briefFormInput,
  briefFormProblems,
  deadlineProblem,
  deadlineWindowHint,
  hasBriefFormProblems,
  initialBriefFormValues,
  unavailableTaskTypesMessage,
} from "../brief-form";

const ILLUSTRATION = {
  id: "11",
  slug: "illustration",
  title: "Illustration",
  deadline: { earliest: "2026-11-16", latest: "2026-12-31", weekdaysOnly: true },
  questions: [
    { id: "q-style", title: "Style", required: true, answerType: "select", options: ["Flat", "3D"] },
    { id: "q-print", title: "For print", required: false, answerType: "checkbox" },
    { id: "q-notes", title: "Notes", required: false, answerType: "textarea" },
  ],
};

const FORM: HumanBriefForm = {
  taskTypes: [ILLUSTRATION, { id: "12", slug: null, title: "Logo", deadline: null, questions: [] }],
  canSubmit: true,
  reasonCode: null,
  brands: [{ id: "b1", name: "Rusty" }],
  defaults: {
    title: "Rusty mascot",
    description: "Rusty in famous paintings",
    taskTypeId: "11",
    answers: [{ questionId: "q-style", value: ["Flat"] }],
    links: ["https://example.com/rusty"],
    deadline: null,
    brandId: "gone",
  },
  drafted: false,
};

describe("the brief form (#4707)", () => {
  test("opens with the drafted values; a brand no longer offered is dropped", () => {
    expect(initialBriefFormValues(FORM)).toEqual({
      title: "Rusty mascot",
      description: "Rusty in famous paintings",
      taskTypeId: "11",
      answers: { "q-style": ["Flat"] },
      linksText: "https://example.com/rusty",
      deadline: "",
      brandId: null,
    });
  });

  test("picks the only offered type for the customer, and none of several", () => {
    const pinned = { ...FORM, taskTypes: [ILLUSTRATION], defaults: { ...FORM.defaults, taskTypeId: null } };
    expect(initialBriefFormValues(pinned).taskTypeId).toBe("11");
    expect(initialBriefFormValues({ ...FORM, defaults: { ...FORM.defaults, taskTypeId: null } }).taskTypeId).toBeNull();
  });

  test("says what is missing: the deadline and every required answer of the picked type", () => {
    const values = { ...initialBriefFormValues(FORM), answers: {} };
    const problems = briefFormProblems(values, FORM);
    expect(problems).toEqual({ deadline: "Pick a deadline.", questions: { "q-style": "Required." } });
    expect(hasBriefFormProblems(problems)).toBe(true);
    expect(
      hasBriefFormProblems(briefFormProblems({ ...initialBriefFormValues(FORM), deadline: "2026-11-17" }, FORM)),
    ).toBe(false);
  });

  test("holds the deadline to the type's window and weekdays", () => {
    expect(deadlineProblem("2026-11-15", ILLUSTRATION)).toBe("Pick a date between Nov 16, 2026 and Dec 31, 2026.");
    expect(deadlineProblem("2026-11-21", ILLUSTRATION)).toBe("Pick a weekday.");
    expect(deadlineProblem("2026-11-20", ILLUSTRATION)).toBeNull();
    expect(deadlineProblem("2027-05-01", undefined)).toBeNull();
  });

  test("sends only the picked type's answers, leaves out an empty optional one, one link per line", () => {
    const values = {
      ...initialBriefFormValues(FORM),
      answers: { "q-style": ["3D"], "q-print": true, "q-notes": "  ", "q-elsewhere": "drop" },
      linksText: " https://a.example\n\nhttps://a.example\nhttps://b.example ",
      deadline: "2026-11-20",
      brandId: "b1",
    };
    expect(briefFormInput(values, ILLUSTRATION)).toEqual({
      title: "Rusty mascot",
      description: "Rusty in famous paintings",
      taskTypeId: "11",
      answers: [
        { questionId: "q-style", value: ["3D"] },
        { questionId: "q-print", value: true },
      ],
      links: ["https://a.example", "https://b.example"],
      deadline: "2026-11-20",
      brandId: "b1",
    });
  });

  test("names the days a type accepts", () => {
    expect(deadlineWindowHint(ILLUSTRATION)).toBe("Between Nov 16, 2026 and Dec 31, 2026, weekdays only.");
    expect(deadlineWindowHint(undefined)).toBeNull();
  });

  test("asks to retry only when the task types are down, not when the account cannot order", () => {
    expect(unavailableTaskTypesMessage("unavailable")).toContain("Try again");
    expect(unavailableTaskTypesMessage("acting_user_refused")).not.toContain("Try again");
  });
});

describe("briefFormDescription (#4708)", () => {
  test("a form opened with the Marketplace's draft asks the customer to check it", () => {
    expect(briefFormDescription({ ...FORM, drafted: true })).toBe(
      "We drafted this from your request. Check it and send it to the designer.",
    );
    expect(briefFormDescription(FORM)).toBe("Check your request and send it to the designer.");
    expect(briefFormDescription(null)).toBe("Check your request and send it to the designer.");
  });
});
