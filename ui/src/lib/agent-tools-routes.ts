export const AGENT_TOOLS_PATH = "/explore";
const RECENTS_PATH = "/recents";

export interface AgentToolRouteScope {
  projectId?: string | null;
  taskId?: string | null;
  from?: string | null;
}

export interface AgentToolConnectPromptInput {
  displayName: string;
  slug: string;
  endpointUrl?: string | null;
  transportKind?: string | null;
  installationStatus?: string | null;
  healthStatus?: string | null;
  lastErrorMessage?: string | null;
  secretSchema?: Record<string, unknown> | null;
  registryMetadata?: Record<string, unknown> | null;
}

export interface AgentToolInstallationGuideStep {
  title: string;
  body: string;
}

export interface AgentToolInstallationGuide {
  summary: string;
  prerequisites: string[];
  steps: AgentToolInstallationGuideStep[];
  docsUrl: string | null;
}

export interface AgentToolInstallationGuideInput {
  registryMetadata?: Record<string, unknown> | null;
}

export function buildAgentToolsPath(scope: AgentToolRouteScope = {}): string {
  const qs = buildAgentToolsSearch(scope);
  const params = new URLSearchParams(qs);
  params.set("type", "apps");
  return `${AGENT_TOOLS_PATH}?${params.toString()}`;
}

/**
 * Reads an Apps list address (`buildAgentToolsPath`): whether a path is one, and the project it
 * names. The tab strip names, marks and reuses these tabs from it, so the builder and its readers
 * share one definition of the address.
 */
export function readAgentToolsAppsPath(path: string): { projectId: string | null } | null {
  const [pathname, search = ""] = (path.split("#", 1)[0] ?? "").split("?", 2);
  const params = new URLSearchParams(search);
  if (pathname !== AGENT_TOOLS_PATH || params.get("type") !== "apps") return null;
  return { projectId: params.get("project") || null };
}

/** The tab name of a project's Apps list: "<Project> Apps", or "Apps" while the name is unknown or blank. */
export function projectAppsTitle(projectName: string | null | undefined): string {
  const name = projectName?.trim();
  return name ? `${name} Apps` : "Apps";
}

export function buildAgentToolPath(toolKey: string, scope: AgentToolRouteScope = {}): string {
  const qs = buildAgentToolsSearch(scope);
  const path = `${AGENT_TOOLS_PATH}/apps/${encodeURIComponent(toolKey)}`;
  return qs ? `${path}?${qs}` : path;
}

export function buildAgentToolConnectPrompt(tool: AgentToolConnectPromptInput): string {
  const requiredSetup = requiredSecretNames(tool.secretSchema);
  const installationGuide = getAgentToolInstallationGuide(tool);
  return [
    `Connect the App "${tool.displayName}" for this project.`,
    "",
    `App slug: ${tool.slug}`,
    `Endpoint: ${tool.endpointUrl ?? "not configured"}`,
    `Transport: ${tool.transportKind ?? "unknown"}`,
    `Current status: ${tool.installationStatus ?? "not installed"}`,
    `Required setup: ${requiredSetup.length > 0 ? requiredSetup.join(", ") : "none declared"}`,
    ...formatInstallationGuideForPrompt(installationGuide),
    "",
    "Guide me through the connection flow, collect only the minimum required setup details, test the MCP connection, and enable the app for this project after it is configured.",
    "Use the installation instructions as the source of truth. Do not ask the user to guess authentication methods; ask only for the next concrete credential or action required by those instructions.",
    "Do not publish, schedule, delete, or mutate external data without explicit approval.",
  ].join("\n");
}

export function buildAgentToolConnectDraftPath(tool: AgentToolConnectPromptInput): string {
  const qs = new URLSearchParams({ prompt: buildAgentToolConnectPrompt(tool) });
  return `${RECENTS_PATH}?${qs.toString()}`;
}

export function buildAgentToolDoctorPrompt(tool: AgentToolConnectPromptInput): string {
  return [
    `Run App Doctor for the connected App "${tool.displayName}" in this project.`,
    "",
    `App slug: ${tool.slug}`,
    `Endpoint: ${tool.endpointUrl ?? "not configured"}`,
    `Transport: ${tool.transportKind ?? "unknown"}`,
    `Current status: ${tool.installationStatus ?? "unknown"}`,
    `Health status: ${tool.healthStatus ?? "unknown"}`,
    `Last error: ${tool.lastErrorMessage ?? "none recorded"}`,
    "",
    "Investigate the current app setup end to end: catalog metadata, installation state, project/task binding, stored configuration, health check result, and runtime availability.",
    "Run safe read-only diagnostics first. If an Awesomic-side fix is clear and low-risk, apply it. If credentials, OAuth reauthorization, or external vendor settings are required, ask for the exact missing item instead of guessing.",
    "After any local fix, test the MCP connection again and summarize what changed, what still fails, and the next required action.",
    "Do not publish, schedule, delete, or mutate external data without explicit approval.",
  ].join("\n");
}

export function buildAgentToolDoctorDraftPath(tool: AgentToolConnectPromptInput): string {
  const qs = new URLSearchParams({ prompt: buildAgentToolDoctorPrompt(tool) });
  return `${RECENTS_PATH}?${qs.toString()}`;
}

function buildAgentToolsSearch(scope: AgentToolRouteScope): string {
  const qs = new URLSearchParams();
  if (scope.projectId) qs.set("project", scope.projectId);
  if (scope.taskId) qs.set("task", scope.taskId);
  if (scope.from) qs.set("from", scope.from);
  return qs.toString();
}

function requiredSecretNames(secretSchema: AgentToolConnectPromptInput["secretSchema"]): string[] {
  if (!secretSchema) return [];
  return Object.entries(secretSchema)
    .filter(([, rawDef]) => {
      if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) return false;
      return (rawDef as { required?: unknown }).required === true;
    })
    .map(([key]) => key);
}

export function getAgentToolInstallationGuide(
  tool: AgentToolInstallationGuideInput,
): AgentToolInstallationGuide | null {
  const rawGuide = tool.registryMetadata?.installationGuide;
  if (!rawGuide || typeof rawGuide !== "object" || Array.isArray(rawGuide)) return null;

  const guide = rawGuide as Record<string, unknown>;
  const summary = stringValue(guide.summary);
  const steps = installationSteps(guide.steps);
  if (!summary || steps.length === 0) return null;

  return {
    summary,
    prerequisites: stringArrayValue(guide.prerequisites),
    steps,
    docsUrl: stringValue(guide.docsUrl),
  };
}

function formatInstallationGuideForPrompt(guide: AgentToolInstallationGuide | null): string[] {
  if (!guide) return [];
  return [
    "",
    "Installation instructions:",
    guide.summary,
    ...(guide.prerequisites.length > 0 ? ["Prerequisites:", ...guide.prerequisites.map((item) => `- ${item}`)] : []),
    "Steps:",
    ...guide.steps.map((step, index) => `${index + 1}. ${step.title}: ${step.body}`),
    ...(guide.docsUrl ? [`Docs: ${guide.docsUrl}`] : []),
  ];
}

function installationSteps(rawSteps: unknown): AgentToolInstallationGuideStep[] {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return [];
  const steps = rawSteps.map((rawStep) => {
    if (!rawStep || typeof rawStep !== "object" || Array.isArray(rawStep)) return null;
    const step = rawStep as Record<string, unknown>;
    const title = stringValue(step.title);
    const body = stringValue(step.body);
    return title && body ? { title, body } : null;
  });
  if (steps.some((step) => step === null)) return [];
  return steps as AgentToolInstallationGuideStep[];
}

function stringArrayValue(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const values: string[] = [];
  for (const value of raw) {
    const text = stringValue(value);
    if (!text) return [];
    values.push(text);
  }
  return values;
}

function stringValue(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}
