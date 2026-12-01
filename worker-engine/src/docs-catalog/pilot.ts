export const DOCS_PLAN_IDS = ["starter", "pro", "studio"] as const;
export type DocsPlanId = (typeof DOCS_PLAN_IDS)[number];

export type DocsAvailability = { kind: "all" } | { kind: "plan_specific"; plans: readonly DocsPlanId[] };

export const DOCS_TEMPLATE_KINDS = [
  "concept",
  "getting-started",
  "how-to",
  "prompt-pattern",
  "troubleshooting",
  "reference",
] as const;
export type DocsTemplateKind = (typeof DOCS_TEMPLATE_KINDS)[number];

export const DOCS_PILOT_CAPABILITIES = [
  { id: "what-is-studio", templateKind: "concept", category: "start", availability: { kind: "all" } },
  { id: "first-generation", templateKind: "getting-started", category: "start", availability: { kind: "all" } },
  { id: "how-the-agent-works", templateKind: "concept", category: "start", availability: { kind: "all" } },
  { id: "brand-context", templateKind: "concept", category: "start", availability: { kind: "all" } },
  { id: "create-landing-page", templateKind: "how-to", category: "create", availability: { kind: "all" } },
  { id: "create-presentation-deck", templateKind: "how-to", category: "create", availability: { kind: "all" } },
  { id: "create-web-app", templateKind: "how-to", category: "create", availability: { kind: "all" } },
  { id: "create-video", templateKind: "how-to", category: "create", availability: { kind: "all" } },
  { id: "publish-sites", templateKind: "how-to", category: "publish", availability: { kind: "all" } },
  {
    id: "sharing-and-guest-access",
    templateKind: "how-to",
    category: "publish",
    availability: { kind: "all" },
  },
  { id: "skills", templateKind: "reference", category: "extend", availability: { kind: "all" } },
  { id: "apps-and-tools", templateKind: "reference", category: "extend", availability: { kind: "all" } },
  { id: "scheduled-runs", templateKind: "how-to", category: "extend", availability: { kind: "all" } },
  {
    id: "writing-effective-briefs",
    templateKind: "prompt-pattern",
    category: "prompting",
    availability: { kind: "all" },
  },
  {
    id: "landing-page-prompt-patterns",
    templateKind: "prompt-pattern",
    category: "prompting",
    availability: { kind: "all" },
  },
  {
    id: "generation-failed-or-stuck",
    templateKind: "troubleshooting",
    category: "help",
    availability: { kind: "all" },
  },
  {
    id: "capabilities-models-and-limits",
    templateKind: "reference",
    category: "help",
    availability: { kind: "all" },
  },
] as const satisfies readonly {
  id: string;
  templateKind: DocsTemplateKind;
  category: "start" | "create" | "publish" | "extend" | "prompting" | "help";
  availability: DocsAvailability;
}[];

export type DocsPilotCapabilityId = (typeof DOCS_PILOT_CAPABILITIES)[number]["id"];

export const DOCS_PILOT_CAPABILITY_IDS = DOCS_PILOT_CAPABILITIES.map(
  ({ id }) => id,
) as readonly DocsPilotCapabilityId[];

export const DOCS_PILOT_CATEGORIES = [
  {
    id: "start",
    label: "Start",
    capabilityIds: DOCS_PILOT_CAPABILITIES.filter(({ category }) => category === "start").map(({ id }) => id),
  },
  {
    id: "create",
    label: "Create",
    capabilityIds: DOCS_PILOT_CAPABILITIES.filter(({ category }) => category === "create").map(({ id }) => id),
  },
  {
    id: "publish",
    label: "Publish and collaborate",
    capabilityIds: DOCS_PILOT_CAPABILITIES.filter(({ category }) => category === "publish").map(({ id }) => id),
  },
  {
    id: "extend",
    label: "Extend and automate",
    capabilityIds: DOCS_PILOT_CAPABILITIES.filter(({ category }) => category === "extend").map(({ id }) => id),
  },
  {
    id: "prompting",
    label: "Prompting",
    capabilityIds: DOCS_PILOT_CAPABILITIES.filter(({ category }) => category === "prompting").map(({ id }) => id),
  },
  {
    id: "help",
    label: "Help and reference",
    capabilityIds: DOCS_PILOT_CAPABILITIES.filter(({ category }) => category === "help").map(({ id }) => id),
  },
] as const;

export const DOCS_CHANGELOG_ROUTE = "/docs/changelog";

export function docsCapabilityRoute(id: DocsPilotCapabilityId): `/docs/capabilities/${DocsPilotCapabilityId}` {
  return `/docs/capabilities/${id}`;
}

export function docsRawCapabilityRoute(
  id: DocsPilotCapabilityId,
): `/docs/raw/capabilities/${DocsPilotCapabilityId}.md` {
  return `/docs/raw/capabilities/${id}.md`;
}

export function docsPilotCapability(id: string) {
  return DOCS_PILOT_CAPABILITIES.find((candidate) => candidate.id === id);
}
