// Not in the open-source edition. Private source: same path.
// The open-source edition publishes no plans-and-credits page, so it is not a topic here.
export const DOCS_TOPIC_TITLES = {
  "what-is-studio": "What is Awesomic?",
  "first-generation": "Start your first generation",
  "how-the-agent-works": "How the agent works",
  "brand-context": "Add brand context",
  "create-landing-page": "Create a landing page",
  "create-presentation-deck": "Create a presentation deck",
  "create-web-app": "Create a web app",
  "create-video": "Create a video",
  "publish-sites": "Publish a Studio site",
  "sharing-and-guest-access": "Sharing and guest access",
  skills: "Skills",
  "apps-and-tools": "Apps, tools, and the MCP API",
  "scheduled-runs": "Scheduled runs",
  "writing-effective-briefs": "Write an effective brief",
  "landing-page-prompt-patterns": "Landing-page prompt patterns",
  "generation-failed-or-stuck": "Generation failed or is stuck",
  "capabilities-models-and-limits": "Capabilities, models, and limits",
} as const;

export type DocsTopicId = keyof typeof DOCS_TOPIC_TITLES;

export const DOCS_TOPIC_IDS = Object.keys(DOCS_TOPIC_TITLES) as DocsTopicId[];

const DOCS_TOPIC_SET: ReadonlySet<string> = new Set(DOCS_TOPIC_IDS);
const DOCS_CAPABILITY_ROOT = "/docs/capabilities";

export function buildDocsHref(topic: DocsTopicId): string {
  return `${DOCS_CAPABILITY_ROOT}/${topic}`;
}

export function isDocsTopicId(value: string): value is DocsTopicId {
  return DOCS_TOPIC_SET.has(value);
}

export function resolveDocCitation(value: string): { id: DocsTopicId; href: string; title: string } | null {
  if (!value.startsWith("doc:")) return null;
  const id = value.slice("doc:".length);
  if (!isDocsTopicId(id)) return null;
  return { id, href: buildDocsHref(id), title: DOCS_TOPIC_TITLES[id] };
}
