/**
 * Triage and personas (#4877): which Awesomic task category a request is, and
 * which professional interviews it.
 *
 * The categories are Awesomic's own (the human task form of the
 * Marketplace app), so a planner brief stays comparable with the
 * Talent flow. They are a different axis from the playbook's design task types
 * (`PlannerCatalog.taskTypes`): a task type picks the topics the rules allow
 * and is null for writing-only work; a category says what kind of work it is,
 * for every request, and picks the persona. The model returns both in the same
 * reply.
 *
 * Both lists are closed. A category the model names that is not here reads as
 * no category, and a request with no category, or one without a persona of its
 * own yet, is interviewed by the generalist (today's behavior).
 */

/** Awesomic's task categories, in the order the task form shows them: snake_case id and display label. */
export const PLANNER_CATEGORIES = [
  { id: "landing_page", label: "Landing Page" },
  { id: "website_app", label: "Website & App" },
  { id: "mobile_app", label: "Mobile App" },
  { id: "logo_identity", label: "Logo & Identity" },
  { id: "banner_digital_ads", label: "Banner & Digital ads" },
  { id: "print_packing", label: "Print & Packing" },
  { id: "presentation", label: "Presentation" },
  { id: "email", label: "Email" },
  { id: "book", label: "Book" },
  { id: "custom_illustration", label: "Custom illustration" },
  { id: "photo_image", label: "Photo & Image" },
  { id: "ai_photo_session", label: "AI Photo Session" },
  { id: "motion", label: "Motion" },
  { id: "motion_3d", label: "3D Motion" },
  { id: "video_production", label: "Video Production" },
  { id: "ai_video", label: "AI Video" },
  { id: "video_recording", label: "Video Recording" },
  { id: "webflow", label: "Webflow" },
  { id: "wordpress", label: "WordPress" },
  { id: "webflow_app", label: "Webflow & App" },
  { id: "copywriting", label: "Copywriting" },
  { id: "seo_aeo", label: "SEO & AEO" },
  { id: "qa", label: "QA" },
  { id: "other", label: "Other" },
] as const;

/** A question, a small edit or anything else that is not work to make. */
export const NOT_A_TASK = "not_a_task";

export type PlannerTaskCategory = (typeof PLANNER_CATEGORIES)[number]["id"];
export type PlannerCategory = PlannerTaskCategory | typeof NOT_A_TASK;

/** Every value the reply's `category` may take, in the prompt's order. */
export const PLANNER_CATEGORY_IDS: readonly PlannerCategory[] = [
  ...PLANNER_CATEGORIES.map((category) => category.id),
  NOT_A_TASK,
];

/** The professionals who interview a request. Each one has a guide (`guides/`). */
export const PLANNER_PERSONAS = [
  "web_ui_designer",
  "brand_designer",
  "graphic_designer",
  "illustrator",
  "motion_designer",
  "no_code_developer",
  "copywriter",
  "generalist",
] as const;
export type PlannerPersona = (typeof PLANNER_PERSONAS)[number];

/** The persona for every category without one of its own (QA, Other), and for no category at all. */
const DEFAULT_PERSONA: PlannerPersona = "generalist";

/**
 * The categories each specialist persona owns (#4877–#4884). A category not
 * listed here (QA, Other, not a task) is the generalist's.
 */
const PERSONA_CATEGORIES: Readonly<Partial<Record<PlannerPersona, readonly PlannerCategory[]>>> = {
  web_ui_designer: ["landing_page", "website_app", "mobile_app"],
  brand_designer: ["logo_identity"],
  graphic_designer: ["banner_digital_ads", "print_packing", "presentation", "email", "book"],
  illustrator: ["custom_illustration", "photo_image", "ai_photo_session"],
  motion_designer: ["motion", "motion_3d", "video_production", "ai_video", "video_recording"],
  // Builds from a finished design (Framer requests too: they file under Webflow).
  no_code_developer: ["webflow", "wordpress", "webflow_app"],
  copywriter: ["copywriting", "seo_aeo"],
};

/** Which persona interviews a request of this category. Fails closed: anything unlisted is the generalist. */
export function personaForCategory(category: PlannerCategory | null): PlannerPersona {
  if (category === null) return DEFAULT_PERSONA;
  for (const [persona, categories] of Object.entries(PERSONA_CATEGORIES)) {
    if (categories.includes(category)) return persona as PlannerPersona;
  }
  return DEFAULT_PERSONA;
}

/** The categories a persona owns, for the prompt's persona index; the generalist owns the rest. */
export function personaCategories(persona: PlannerPersona): readonly PlannerCategory[] {
  if (persona === DEFAULT_PERSONA) {
    const owned = new Set(Object.values(PERSONA_CATEGORIES).flat());
    return PLANNER_CATEGORY_IDS.filter((id) => !owned.has(id));
  }
  return PERSONA_CATEGORIES[persona] ?? [];
}

function normalized(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/&/g, " ")
    .replace(/[\s-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
}

/**
 * The category the model named: an id or a display label, case and spacing
 * aside ("Landing Page", "website & app", "not a task"). Anything else, or no
 * string at all, is null: the request is then interviewed by the generalist.
 */
export function parsePlannerCategory(value: unknown): PlannerCategory | null {
  if (typeof value !== "string") return null;
  const wanted = normalized(value);
  if (!wanted) return null;
  if (wanted === NOT_A_TASK) return NOT_A_TASK;
  return (
    PLANNER_CATEGORIES.find((category) => category.id === wanted || normalized(category.label) === wanted)?.id ?? null
  );
}
