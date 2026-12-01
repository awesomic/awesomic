/**
 * The brief planner's shapes (AWE-242).
 *
 * One contract, three readers:
 *   - the REST routes (`GET /tasks/:id/brief`, `POST /tasks/:id/brief/answer`),
 *     which put it on the wire in snake_case;
 *   - the first agent message's envelope, which carries it in camelCase like
 *     the other structured fields on a user message;
 *   - the UI, which reads camelCase.
 *
 * The domain shape below is camelCase (the repo's TS convention); the wire
 * serializer in `api/routes/brief-planner.ts` is the single place that turns it
 * into snake_case.
 */

/** The field the structured brief travels on, in a message's envelope. */
export const BRIEF_MESSAGE_FIELD = "brief";

/**
 * How a card takes its answer: `choice` (options plus a free answer), `text`
 * (a short typed answer, e.g. the name), `url` (a web address) or `open_text`
 * (a large text box with hint prompts underneath, e.g. about the business, #4876).
 */
export const BRIEF_QUESTION_KINDS = ["choice", "text", "url", "open_text"] as const;
export type BriefQuestionKind = (typeof BRIEF_QUESTION_KINDS)[number];

/**
 * The kinds a client from before #4876 reads. Its question schema is strict
 * and knows neither `open_text` nor `hints`, and a browser or desktop session
 * keeps running that code after the worker deploys, so such a client is served
 * an open text as a `text` card and no `hints` at all.
 */
export const LEGACY_BRIEF_QUESTION_KINDS = ["choice", "text", "url"] as const;
export type LegacyBriefQuestionKind = (typeof LEGACY_BRIEF_QUESTION_KINDS)[number];

/**
 * The request header a client sends on every brief planner request to say it
 * reads the current question shape (`open_text` and `hints`, #4876), and the
 * one value that says so. A request without it gets the legacy shape. The UI
 * mirrors both literals in `ui/src/api/brief-planner.ts`; a parity test pins them.
 */
export const BRIEF_PLAN_VERSION_HEADER = "X-Brief-Plan-Version";
export const BRIEF_PLAN_VERSION = "2";

/** Which question shape a plan response is written in: `current` only for a client that declared it. */
export type BriefPlanWireShape = "legacy" | "current";

/**
 * The name card's own option (#4876): the person has no name yet. The build
 * then uses a working name and says so, so it can be changed later. A fixed id,
 * so the brief reads the choice without matching its label.
 */
export const NO_NAME_OPTION = { id: "no_name", label: "No name yet" } as const;

/**
 * How the planner's own palette option starts (#4879): "Pick for me: sage
 * #9CAF88, cream #F5F0E1, clay #C26A4A". The prompt tells the model to write it
 * so (`guides/basics.md`), and the brief reads an answer that starts with it as
 * the studio's palette the client accepted.
 */
export const PICK_FOR_ME_LABEL = "Pick for me";

/** The most colours a "Pick for me" palette carries into the brief and onto the card. */
export const MAX_PALETTE_COLORS = 5;
/** The longest colour name kept: a short name, never a sentence. */
export const MAX_COLOR_NAME_CHARS = 24;
/**
 * One palette entry (#4879): a short name of letters, spaces and hyphens, then a
 * 6-digit hex colour. The one grammar of a palette: the worker parses the brief
 * with it, and the UI mirrors it (pinned by a parity test).
 */
export const PALETTE_ENTRY_PATTERN = new RegExp(
  `^([A-Za-z][A-Za-z -]{0,${MAX_COLOR_NAME_CHARS - 1}})\\s+(#[0-9A-Fa-f]{6})$`,
);

export interface PaletteColor {
  name: string;
  hex: string;
}

/**
 * The colours of a "Pick for me" option label ("Pick for me: sage #9CAF88,
 * cream #F5F0E1"): at most `MAX_PALETTE_COLORS` `name #RRGGBB` pairs, each name
 * letters, spaces and hyphens only. Anything else is dropped; an empty list
 * when the label is not a palette or no pair parses.
 */
export function parsePickedPalette(label: string): PaletteColor[] {
  const prefix = `${PICK_FOR_ME_LABEL}:`;
  if (!label.startsWith(prefix)) return [];
  return label
    .slice(prefix.length)
    .split(",")
    .map((entry) => PALETTE_ENTRY_PATTERN.exec(entry.trim()))
    .filter((match): match is RegExpExecArray => match !== null)
    .slice(0, MAX_PALETTE_COLORS)
    .map((match) => ({ name: (match[1] ?? "").trim(), hex: (match[2] ?? "").toUpperCase() }));
}

/**
 * What became of a recent plan in Admin's review (#4878): built or skipped
 * after the questions, still open, straight to build, or planning failed.
 * The UI mirrors it for its labels (parity test) and reads any other value as is.
 */
export const RECENT_PLAN_RESULTS = ["built", "skipped", "open", "straight", "failed"] as const;
export type RecentPlanResult = (typeof RECENT_PLAN_RESULTS)[number];

/**
 * The states a plan row can be in.
 *
 * `skipped_disabled` is not one of them: it is the answer the routes give
 * when the planner is off and no plan is written at all. A row in a state the
 * state machine cannot reason about is a state nobody can leave.
 */
export const BRIEF_PLAN_STATUSES = ["planning", "ready", "building", "built"] as const;
export type BriefPlanStatus = (typeof BRIEF_PLAN_STATUSES)[number];

export const BRIEF_OUTCOMES = ["build", "skip"] as const;
export type BriefOutcome = (typeof BRIEF_OUTCOMES)[number];

/** One tappable option of a `choice` question. */
export interface BriefOption {
  id: string;
  label: string;
}

/** One question card. */
export interface BriefQuestion {
  id: string;
  /** The playbook topic this question covers; the code filters on it. */
  topic: string;
  /** The card's short label — at most 24 characters. */
  header: string;
  /** The question itself. */
  text: string;
  kind: BriefQuestionKind;
  options: BriefOption[];
  /** Whether the card may carry an answer of its own. */
  allowOther: boolean;
  /** An `open_text` card's hint prompts, shown under the text box (#4876). Absent on every other kind. */
  hints?: string[];
  /**
   * Which planner layer asked it (#4710): a base question any request may get, or
   * a design task type's playbook hint. Absent on questions asked before #4715.
   */
  layer?: "base" | "task_type";
}

/** What the client answered to one question. */
export interface BriefAnswer {
  optionIds?: string[];
  text?: string;
}

/** One answer on the wire: the question id is a value, never a key (see `roundAnswersWire`). */
export interface BriefAnswerWire {
  question_id: string;
  option_ids?: string[];
  text?: string;
}

/** One round: the questions asked, and what answered them. */
export interface BriefRound {
  questions: BriefQuestion[];
  answers: Record<string, BriefAnswer | null>;
  askedAt: string;
  answeredAt: string | null;
}

/**
 * What the lookup found on the client's website (AWE-244).
 *
 * The logo is the Studio URL of the stored team asset, never the client's own
 * site URL: the app must never hotlink the client's site, and the brief
 * carries the site's URL only as the record of where the brand came from.
 */
export interface BrandFacts {
  /** The name the site calls itself. Without it there is no brand. */
  name: string;
  /** The Studio URL of the logo, or null when the site had none we can serve. */
  logoUrl: string | null;
  /** The site's colours, as hex. */
  colors: string[];
  /** The one line the site writes about itself. */
  tagline: string | null;
}

/**
 * What a lookup produced: the facts, and the logo bytes to store. The bytes
 * never enter the plan: they become a team asset and the plan carries its URL.
 */
export interface BrandLookup {
  facts: BrandFacts;
  logo: Uint8Array | null;
}

/** Where a brand is in its life: never looked up, looking, found, or nothing there. */
export const BRAND_LOOKUP_STATUSES = ["idle", "looking", "found", "not_found", "saved"] as const;
export type BrandLookupStatus = (typeof BRAND_LOOKUP_STATUSES)[number];

/**
 * Why a lookup found no brand.
 *
 * The card says what happened: a site that gave nothing usable, an address
 * the guard refused, a site that took too long, a site that could not be
 * reached. "Not found" on its own would be a lie for the last three.
 */
export const BRAND_LOOKUP_REASONS = ["no_brand", "blocked", "timeout", "error"] as const;
export type BriefBrandReason = (typeof BRAND_LOOKUP_REASONS)[number];

/**
 * What a website the client named is for (#4462): their own brand's site, a
 * site they only like, or a site whose role nobody has said yet.
 */
export const BRIEF_SITE_INTENTS = ["own", "reference", "unknown"] as const;
export type BriefSiteIntent = (typeof BRIEF_SITE_INTENTS)[number];

/** Where a site came from: the first prompt, or one answer of one round. */
export interface BriefSiteSource {
  kind: "prompt" | "answer";
  round: number | null;
  questionId: string | null;
  topic: string | null;
}

/** One website the client named while briefing. `url` is its normalized form and its identity. */
export interface BriefSite {
  url: string;
  intent: BriefSiteIntent;
  /** The client settled this site's role (or an earlier choice did): it is never asked again. */
  chosen: boolean;
  source: BriefSiteSource;
}

/**
 * The brand a plan carries, with the sites the client named: the sites live
 * here because this column already has its own writers that never touch the
 * plan's version (#4462).
 */
export interface BriefBrandState {
  status: BrandLookupStatus;
  facts: BrandFacts | null;
  /** Why there is no brand, when there is none. */
  reason: BriefBrandReason | null;
  /** Every site named so far, deduplicated. Empty on a plan stored before #4462. */
  sites: BriefSite[];
  /** The site the lookup was started for; a result for any other site is dropped. */
  lookupUrl: string | null;
}

/** The plan as it is stored (one row of `task_brief_plans`). */
export interface BriefPlan {
  taskId: string;
  userId: string;
  teamId: string | null;
  prompt: string;
  modelId: string | null;
  deliverable: string | null;
  status: BriefPlanStatus;
  rounds: BriefRound[];
  summary: string | null;
  brand: BriefBrandState | null;
  /** The context the client's first message carried, kept for the build (AWE-243). Server-only. */
  submissionContext: Record<string, unknown> | null;
  outcome: BriefOutcome | null;
  buildMessageId: string | null;
  plannerError: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * A question as the message envelope carries it: always the legacy shape. The
 * envelope is stored and replayed to whichever client opens the chat, so it
 * cannot know the client's version; "Your brief" reads only the header and the
 * answers, so nothing it shows is lost.
 */
export interface BriefMessageQuestion extends Omit<BriefQuestion, "kind" | "hints"> {
  kind: LegacyBriefQuestionKind;
}

/**
 * The structured brief carried on the first agent message, so the chat can
 * show "Your brief" instead of the raw text block (the UI renders it in the
 * next subtask; this subtask only puts it on the wire).
 */
export interface BriefMessageWire {
  deliverable: string | null;
  summary: string | null;
  outcome: BriefOutcome;
  rounds: Array<{ questions: BriefMessageQuestion[]; answers: BriefAnswerWire[] }>;
}

/** What the client may add to the brief at build time. */
export interface BriefExtras {
  notes?: string;
}
