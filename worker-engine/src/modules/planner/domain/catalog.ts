/**
 * What the planner knows about topics and task types (#4715, #4876).
 *
 * Two layers decide the questions:
 *   - the **base** topics: asked of every request, design or not. Three of
 *     them are the **client basics** (`CLIENT_BASICS`: name, website, about
 *     the business), asked first, before anything about the deliverable;
 *   - the **task type** hints: when the request is a known design task type,
 *     its playbook topics are passed to the model as hints. They are hints,
 *     not a gate: a request with no design task type still gets base questions.
 *
 * The playbook itself stays with the product team's table
 * (`agent/brief-planner/playbook.ts`); the planner receives it as a
 * `PlannerCatalog`, so this module owns no copy of it.
 */

/** A topic the planner may ask about, with the markers that say a request already answers it. */
export interface PlannerTopic {
  id: string;
  header: string;
  /** Lower-case words or phrases; one of them in the request means the topic is answered. */
  answeredBy: readonly string[];
  /**
   * How its card takes the answer. `url`: a web address (the website, a
   * reference), and the composer files a URL under it. `text`: a short typed
   * answer (the name). `open_text`: a large text box with hint prompts (about
   * the business). Absent: a choice with a free answer.
   */
  kind?: "url" | "text" | "open_text";
  /** An `open_text` topic's default hint prompts, when the model gives none of its own. */
  hints?: readonly string[];
}

/** A design task type and the playbook topics it adds as hints. */
export interface PlannerTaskType {
  id: string;
  /** The person-facing name: the one the planning line and the brief show. */
  label: string;
  /** What the model is told the task type is, when the name alone could mislead it. */
  modelDescription?: string;
  /** The playbook topics, the ones it needs first. */
  hints: readonly string[];
  /** The hints the deliverable must have: asked before the ones that would only sharpen it. */
  mustAsk?: readonly string[];
  /** Client basics this task type never asks (a logo has no website to read its brand from yet). */
  skipBasics?: readonly string[];
  /**
   * The client basics are the model's call, never added by the rules (#4884):
   * copy for a business asks them, a personal text (a birthday message) needs none.
   */
  basicsOptional?: boolean;
}

export interface PlannerCatalog {
  /** Every playbook topic, so a hint question is checked against its own markers. */
  topics: readonly PlannerTopic[];
  /** The design task types the model may classify a request as. */
  taskTypes: readonly PlannerTaskType[];
  /** A remix's own task type: the template is the starting point, never what to build. */
  remix: PlannerTaskType;
  /** Topics only a remix may ask (what to change in the template). */
  remixOnlyTopics: readonly string[];
  /**
   * What a person with no website is asked in its place (their vibe): allowed
   * as hints of any design task type that asks the website.
   */
  noWebsiteTopics: readonly string[];
}

/**
 * The base layer: the gaps almost every request can have, design or not.
 * The model writes the question and its options; these ids let the code tell
 * whether the request already answers it.
 */
export const BASE_TOPICS: readonly PlannerTopic[] = [
  {
    id: "goal",
    header: "Goal",
    answeredBy: [
      "goal",
      "purpose",
      "objective",
      "to collect",
      "to sell",
      "to promote",
      "to book",
      "to launch",
      "to drive",
      "to raise",
      "sign ups",
      "signups",
      "bookings",
    ],
  },
  {
    id: "audience",
    header: "Audience",
    answeredBy: [
      "audience",
      "for customers",
      "for clients",
      "for users",
      "target group",
      "for investors",
      "investor",
      "investors",
      "for professionals",
      "for teams",
      "for founders",
      "for students",
      "b2b",
      "b2c",
    ],
  },
  {
    id: "content",
    header: "Content",
    answeredBy: ["content:", "the copy", "copy:", "text:", "slides:", "sections:"],
  },
  // The client basics (#4876, the brief spec, step 1). Their order is the order they are asked in.
  {
    id: "name",
    header: "Name",
    kind: "text",
    answeredBy: ["called", "named", "our name", "brand name", "company name", "business name"],
  },
  // The website is a client basic too, but its topic (a `url` card, its
  // markers) has one owner: the playbook (`catalog.topics`).
  {
    id: "about_business",
    header: "About",
    kind: "open_text",
    hints: [
      "How it started",
      "Where you're based",
      "Where you serve or deliver",
      "Who your customers are",
      "What makes you different",
      "Numbers you're proud of",
    ],
    // No markers: words like "we are a bakery" name the kind of business, not
    // the business itself. Whether the request describes it is the model's
    // verdict (`business_described`), which the rules follow.
    answeredBy: [],
  },
  {
    id: "tone",
    header: "Tone",
    // Only words about the voice itself: "a minimal page" or "a warm bakery" says nothing about the tone.
    answeredBy: ["tone", "tone of voice", "friendly tone", "formal tone", "casual tone", "playful tone"],
  },
];

export const BASE_TOPIC_IDS: ReadonlySet<string> = new Set(BASE_TOPICS.map((topic) => topic.id));

/**
 * The client basics every design task needs, in the order they are asked
 * (#4876). `name` and `about_business` are base topics owned here; `website`
 * is the playbook's topic.
 */
export const CLIENT_BASICS: readonly string[] = ["name", "website", "about_business"];

/**
 * The markers that answer a topic. A base topic answers with its own narrow
 * markers; when it is also one of the design task type's hints, the playbook's
 * markers for it count too ("copy" answers a landing page's content, never a
 * cold email's offer).
 */
export function topicMarkers(catalog: PlannerCatalog, id: string, asHint: boolean): string[] {
  const base = BASE_TOPICS.filter((topic) => topic.id === id);
  const playbook = base.length === 0 || asHint ? catalog.topics.filter((topic) => topic.id === id) : [];
  return [...base, ...playbook].flatMap((topic) => topic.answeredBy);
}

/**
 * The task type the model named, as a catalog id, or null.
 * Anything it names that the catalog does not know is "no design task type":
 * the request keeps its base questions only.
 */
export function resolveTaskType(catalog: PlannerCatalog, value: string | null): PlannerTaskType | null {
  if (!value) return null;
  const wanted = value.trim().toLowerCase();
  return (
    catalog.taskTypes.find((type) => type.id.toLowerCase() === wanted || type.label.toLowerCase() === wanted) ?? null
  );
}

export type PlannerQuestionKind = "choice" | NonNullable<PlannerTopic["kind"]>;

/** The card kind of a topic's question: the base topic's or the playbook's own kind, otherwise a choice. */
export function topicKind(catalog: PlannerCatalog, id: string): PlannerQuestionKind {
  return (
    BASE_TOPICS.find((topic) => topic.id === id)?.kind ??
    catalog.topics.find((topic) => topic.id === id)?.kind ??
    "choice"
  );
}

/** An `open_text` topic's default hint prompts; empty for any other topic. */
export function topicHints(id: string): readonly string[] {
  return BASE_TOPICS.find((topic) => topic.id === id)?.hints ?? [];
}

/** What the model reads for a task type: its description when it has one, else its name. */
export function taskTypeForModel(type: PlannerTaskType): string {
  return type.modelDescription ?? type.label;
}

/** The person-facing name of a catalog task type (or the remix), or null when the id is not one. */
export function taskTypeLabel(catalog: PlannerCatalog, id: string | null): string | null {
  if (!id) return null;
  if (id === catalog.remix.id) return catalog.remix.label;
  return catalog.taskTypes.find((type) => type.id === id)?.label ?? null;
}
