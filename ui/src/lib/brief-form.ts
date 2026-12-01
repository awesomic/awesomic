import type {
  HumanBriefAnswerValue,
  HumanBriefForm,
  HumanBriefFormInput,
  HumanBriefFormTaskType,
} from "@/api/human-task";

/**
 * The Talent brief form (#4707): what the customer fills when the brief agent cannot answer. The
 * worker checks the same rules on submit (`marketplace/brief-settlement.ts` `readyBriefRefusal`);
 * these only say what is missing before the customer presses Send.
 */
export interface BriefFormValues {
  title: string;
  description: string;
  taskTypeId: string | null;
  /** By question id, for every question the form has shown; values of other types are dropped on send. */
  answers: Record<string, HumanBriefAnswerValue>;
  /** One link per line, as the customer edits them. */
  linksText: string;
  /** `YYYY-MM-DD`, or "" while unset. */
  deadline: string;
  brandId: string | null;
}

type Question = HumanBriefFormTaskType["questions"][number];

/** A checkbox answers yes or no, a select picks any of its options, anything else is text. */
export function emptyAnswer(question: Question): HumanBriefAnswerValue {
  if (question.answerType === "checkbox") return false;
  if (question.answerType === "select") return [];
  return "";
}

/** What the form says under its title: a Marketplace draft (#4708) is the customer's to check. */
export function briefFormDescription(form: HumanBriefForm | null): string {
  return form?.drafted
    ? "We drafted this from your request. Check it and send it to the designer."
    : "Check your request and send it to the designer.";
}

/** The form opens with what the worker drafted; a single offered type is picked for the customer. */
export function initialBriefFormValues(form: HumanBriefForm): BriefFormValues {
  const offered = form.taskTypes.some((type) => type.id === form.defaults.taskTypeId);
  const onlyType = form.taskTypes.length === 1 ? (form.taskTypes[0]?.id ?? null) : null;
  return {
    title: form.defaults.title,
    description: form.defaults.description,
    taskTypeId: offered ? form.defaults.taskTypeId : onlyType,
    answers: Object.fromEntries(form.defaults.answers.map((answer) => [answer.questionId, answer.value])),
    linksText: form.defaults.links.join("\n"),
    deadline: form.defaults.deadline ?? "",
    brandId: form.brands.some((brand) => brand.id === form.defaults.brandId) ? form.defaults.brandId : null,
  };
}

/** The question's answer in the shape its type takes; an answer of another shape reads as empty. */
export function answerFor(values: BriefFormValues, question: Question): HumanBriefAnswerValue {
  const value = values.answers[question.id];
  const empty = emptyAnswer(question);
  if (value === undefined) return empty;
  if (Array.isArray(empty)) return Array.isArray(value) ? value : empty;
  return typeof value === typeof empty ? value : empty;
}

function answered(value: HumanBriefAnswerValue): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function isWeekend(day: string): boolean {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return weekday === 0 || weekday === 6;
}

/** A `YYYY-MM-DD` day as "Nov 14, 2026", read as that calendar day wherever the viewer is. */
function dayLabel(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return day;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

/** The days a type accepts, for the deadline field's hint; null when any day is fine. */
export function deadlineWindowHint(type: HumanBriefFormTaskType | undefined): string | null {
  const window = type?.deadline;
  if (!window) return null;
  const range = `Between ${dayLabel(window.earliest)} and ${dayLabel(window.latest)}`;
  return window.weekdaysOnly ? `${range}, weekdays only.` : `${range}.`;
}

/**
 * What the form says when no task type can be ordered. Only an outage is worth retrying; any other
 * reason is the account's, and "try again" would send the customer round in circles.
 */
export function unavailableTaskTypesMessage(reasonCode: string | null): string {
  if (reasonCode === null || reasonCode === "unavailable") {
    return "We can't load the task types right now. Try again in a moment.";
  }
  return "Talent tasks can't be started from this account right now. Contact support and we'll sort it out.";
}

/** Why the deadline cannot be sent for this type, or null when it can. */
export function deadlineProblem(deadline: string, type: HumanBriefFormTaskType | undefined): string | null {
  if (!deadline) return "Pick a deadline.";
  const window = type?.deadline;
  if (!window) return null;
  if (deadline < window.earliest || deadline > window.latest) {
    return `Pick a date between ${dayLabel(window.earliest)} and ${dayLabel(window.latest)}.`;
  }
  if (window.weekdaysOnly && isWeekend(deadline)) return "Pick a weekday.";
  return null;
}

export type BriefFormProblems = Partial<Record<"title" | "description" | "taskType" | "deadline", string>> & {
  questions: Record<string, string>;
};

/** What still stops the form from being sent; empty when it can go. */
export function briefFormProblems(values: BriefFormValues, form: HumanBriefForm): BriefFormProblems {
  const problems: BriefFormProblems = { questions: {} };
  if (!values.title.trim()) problems.title = "Add a title.";
  if (!values.description.trim()) problems.description = "Describe what you need.";
  const type = form.taskTypes.find((candidate) => candidate.id === values.taskTypeId);
  if (!type) problems.taskType = "Pick a task type.";
  const deadline = deadlineProblem(values.deadline, type);
  if (deadline) problems.deadline = deadline;
  for (const question of type?.questions ?? []) {
    if (question.required && !answered(answerFor(values, question))) problems.questions[question.id] = "Required.";
  }
  return problems;
}

export function hasBriefFormProblems(problems: BriefFormProblems): boolean {
  const { questions, ...fields } = problems;
  return Object.keys(fields).length > 0 || Object.keys(questions).length > 0;
}

/**
 * The form as the brief the worker stores: only the picked type's questions, an optional one left
 * empty is left out, and the links one per line.
 */
export function briefFormInput(values: BriefFormValues, type: HumanBriefFormTaskType): HumanBriefFormInput {
  return {
    title: values.title.trim(),
    description: values.description.trim(),
    taskTypeId: type.id,
    answers: type.questions.flatMap((question) => {
      const value = answerFor(values, question);
      if (!question.required && !answered(value)) return [];
      return [{ questionId: question.id, value: typeof value === "string" ? value.trim() : value }];
    }),
    links: [
      ...new Set(
        values.linksText
          .split("\n")
          .map((link) => link.trim())
          .filter(Boolean),
      ),
    ],
    deadline: values.deadline,
    brandId: values.brandId,
  };
}
