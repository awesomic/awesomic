export const SKILL_HANDBOOKS = [
  "artifact-planning",
  "agent-fusion",
  "workspace-safety",
  "brand-consistency",
  "code-project",
  "nextjs-app",
  "skill-creation",
  "data-analysis",
  "report-writing",
  "web-app-craft",
  "landing-page-craft",
  "presentation-design",
  "image-prompting",
  "remotion-video",
  "humanizer",
  "quality-criteria",
  "schedule-management",
  "gstack-office-hours",
  "gstack-plan-ceo-review",
  "gstack-plan-eng-review",
  "gstack-plan-design-review",
  "gstack-plan-devex-review",
  "gstack-autoplan",
  "gstack-spec",
  "gstack-review",
] as const;

export type CapabilitySkill = (typeof SKILL_HANDBOOKS)[number];

export const SUBAGENT_SKILL_MAP: Record<string, readonly CapabilitySkill[]> = {
  "code-builder": [
    "artifact-planning",
    "agent-fusion",
    "workspace-safety",
    "code-project",
    "nextjs-app",
    "remotion-video",
    "skill-creation",
    "gstack-plan-eng-review",
    "gstack-plan-devex-review",
    "gstack-office-hours",
    "gstack-spec",
    "gstack-review",
  ],
  "data-analyst": ["artifact-planning", "workspace-safety", "data-analysis", "report-writing"],
  "doc-writer": [
    "artifact-planning",
    "workspace-safety",
    "report-writing",
    "humanizer",
    "skill-creation",
    "gstack-office-hours",
    "gstack-plan-ceo-review",
    "gstack-plan-devex-review",
    "gstack-autoplan",
    "gstack-spec",
  ],
  "web-app-builder": [
    "artifact-planning",
    "workspace-safety",
    "web-app-craft",
    "nextjs-app",
    "brand-consistency",
    "gstack-plan-eng-review",
    "gstack-plan-design-review",
    "gstack-plan-devex-review",
  ],
  "workspace-reviewer": [
    "artifact-planning",
    "agent-fusion",
    "workspace-safety",
    "code-project",
    "skill-creation",
    "data-analysis",
    "report-writing",
    "gstack-plan-ceo-review",
    "gstack-plan-eng-review",
    "gstack-plan-design-review",
    "gstack-plan-devex-review",
    "gstack-autoplan",
    "gstack-review",
  ],
  designer: [
    "artifact-planning",
    "workspace-safety",
    "landing-page-craft",
    "brand-consistency",
    "image-prompting",
    "quality-criteria",
    "gstack-plan-design-review",
    "gstack-plan-ceo-review",
  ],
  presenter: [
    "artifact-planning",
    "workspace-safety",
    "presentation-design",
    "brand-consistency",
    "image-prompting",
    "quality-criteria",
  ],
  researcher: ["workspace-safety", "brand-consistency"],
  copywriter: ["workspace-safety", "brand-consistency", "report-writing", "humanizer", "gstack-office-hours"],
  "image-generator": ["workspace-safety", "image-prompting", "brand-consistency"],
  "motion-designer": ["workspace-safety", "image-prompting", "remotion-video", "brand-consistency"],
  "quality-reviewer": [
    "artifact-planning",
    "workspace-safety",
    "quality-criteria",
    "brand-consistency",
    "gstack-plan-design-review",
    "gstack-review",
  ],
  "revision-editor": [
    "artifact-planning",
    "workspace-safety",
    "landing-page-craft",
    "presentation-design",
    "brand-consistency",
    "humanizer",
  ],
  "design-director": [
    "workspace-safety",
    "landing-page-craft",
    "presentation-design",
    "brand-consistency",
    "gstack-plan-design-review",
  ],
};

export function skillsForAgents(
  agentNames: readonly string[],
  extraSkills: readonly CapabilitySkill[] = [],
): CapabilitySkill[] {
  const out = new Set<CapabilitySkill>(["artifact-planning", "workspace-safety"]);
  for (const skill of extraSkills) out.add(skill);
  for (const agentName of agentNames) {
    for (const skill of SUBAGENT_SKILL_MAP[agentName] ?? []) out.add(skill);
  }
  return SKILL_HANDBOOKS.filter((skill) => out.has(skill));
}

/** Cap so a prompt full of links can't blow up the workspace prompt. */
const MAX_PROMPT_REFERENCE_URLS = 5;
const PROMPT_URL_RE = /https?:\/\/[^\s<>"'`)\]]+/gi;
const PROMPT_URL_TRAILING_PUNCT = /[).,;:!?\]]+$/;

/**
 * Pull explicit `http(s)://` URLs out of a user prompt so the workspace prompt
 * can tell the agent to browse them itself (via `mcp__browser__browse_url`)
 * instead of a blocking pre-run crawl. Only explicit links count — bare
 * domains (`cerebras.ai`) are too noisy to act on without the user's intent.
 * Strips trailing punctuation, dedupes first-seen, caps the count.
 */
export function extractPromptReferenceUrls(prompt: string | undefined): string[] {
  if (!prompt) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of prompt.matchAll(PROMPT_URL_RE)) {
    const url = match[0].replace(PROMPT_URL_TRAILING_PUNCT, "").trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
    if (out.length >= MAX_PROMPT_REFERENCE_URLS) break;
  }
  return out;
}
