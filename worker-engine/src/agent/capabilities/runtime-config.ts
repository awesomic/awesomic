import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentDefinition, Options as SdkOptions } from "@anthropic-ai/claude-agent-sdk";
import packJson from "@/docs-agent/generated/agent-pack.json";
import { type AgentDocsPack, buildAgentDocsDigest, parseAgentDocsPack } from "@/docs-agent/pack.ts";
import type { DocsPlanId } from "@/docs-catalog/pilot.ts";
import type { MemoryBrokerCapability } from "@/memory/memory-turn-capability.ts";
import {
  PROJECT_FILE_ORGANIZE_TOOL_NAMES,
  PROJECT_FILE_SYNC_ALLOWED_TOOLS,
  PROJECT_FILE_TREE_READ_ALLOWED_TOOLS,
  PROJECT_FILES_MCP_SERVER,
  PROJECT_FILES_TREE_MODE_ENV,
  type ProjectFilesTreeMode,
  withheldProjectFileOrganizeTools,
} from "@/project-files/agent-project-file-sync-contract.ts";
import type { TransferBrokerCapability } from "@/projects/transfer-turn-capability.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import type { AgentProviderId, PromptAppPayload } from "@/shared/types/events.ts";
import { MEMORY_MCP_SERVER } from "@/tools/mcp-memory.ts";
import { TRANSFER_MCP_SERVER, TRANSFER_MCP_TOOL_NAME } from "@/tools/mcp-projects.ts";
import type { ConnectedAgentTool } from "../mcp-bindings.ts";
import { STUDIO_PRODUCT_QUESTIONS_PROMPT } from "../product-questions-prompt.ts";
import { supportsClaudeEffortModel } from "../providers/claude/model-policy.ts";
import type { SavedSkillCatalogStatus } from "../runtime-manual-skill-materialization.ts";
import { BASH_STOP_PROCESS_RULE } from "../stop-own-process-rule.ts";
import type { CanonicalAgent } from "../subagents/capability-loader.ts";
import { loadCanonicalAgents } from "../subagents/capability-loader.ts";
import { cursorSpecialistRosterPrompt } from "../subagents/cursor-specialist-roster.ts";
import { formatVideoSelectionContext, type VideoSelectionContext } from "../video-selection-context.ts";
import { APP_RUNTIME_MCP_SERVER, APP_RUNTIME_PROMPT, SOMIC_APP_RUNTIME_TOOL_NAMES } from "./app-runtime-tool.ts";
import { SUBAGENT_SKILL_MAP } from "./metadata.ts";
import {
  runtimeUnavailableMcpServers,
  runtimeUnavailableToolsNotice,
  withoutToolsOfUnavailableServers,
} from "./runtime-mcp-availability.ts";
import {
  SITE_MANAGEMENT_MCP_SERVER,
  SITE_MANAGEMENT_PROMPT,
  SOMIC_SITE_MANAGEMENT_TOOL_NAMES,
} from "./site-management-broker-contract.ts";
import { SOMIC_STUDIO_DOCS_TOOL_NAMES, STUDIO_DOCS_MCP_SERVER } from "./studio-docs-tool.ts";
import { SOMIC_STUDIO_PLAN_TOOL_NAMES, STUDIO_PLAN_MCP_SERVER } from "./studio-plan-tool.ts";
import {
  SOMIC_CANONICAL_VIDEO_STUDIO_TOOL_NAMES,
  SOMIC_VIDEO_STUDIO_TOOL_NAMES,
  VIDEO_STUDIO_MCP_SERVER,
} from "./video-studio-tool.ts";

export type AgentRuntimeCapabilityConfig = Pick<
  SdkOptions,
  "mcpServers" | "permissionMode" | "settingSources" | "skills" | "agents" | "disallowedTools"
> & {
  allowedTools: string[];
  model?: string;
  provider: AgentProviderId;
  runtimeCapabilityPrompt?: string;
  /** Agent Tools connected to the task; the turn announces only those whose MCP server it mounts. */
  connectedAgentTools?: readonly ConnectedAgentTool[];
  /** Apps the user picked with `/` on this turn; the prompt names only mounted ones. */
  mentionedApps?: readonly PromptAppPayload[];
  /** Per-turn custom MCP header values to redact from provider output. */
  maskValues?: readonly string[];
  /** Server-derived explicit Memory-and-project transfer turn. */
  savedSkillCatalogStatus?: SavedSkillCatalogStatus;
};

export interface RuntimeCapabilityContext {
  sessionId: string;
  taskId?: string;
  /** The user message this turn answers; the project-file and site tools act as its author. */
  messageId?: string;
  projectId?: string | null;
  cwdPath?: string;
  /**
   * The turn works on its project Drive. The host `cwdPath` is not the tree
   * then, so its `.git` says nothing; the workspace prompt states the Drive's answer.
   */
  projectOnDrive?: boolean;
  /** Server-derived: which project_files organize tools this turn's tree can serve. Absent is `files`. */
  projectFilesTreeMode?: ProjectFilesTreeMode;
  workerRoot?: string;
  phase?: string;
  provider: AgentProviderId;
  // The user's prompt is deliberately absent. Tool inventory, MCP mounts and
  // runtime instructions are derived only from server-owned facts (provider,
  // runtime backend, validated selections), so prompt wording cannot decide
  // which App an agent can see. Re-adding a prompt field here would reopen the
  // classifier control plane this type exists to keep out.
  /** Validated native Video Studio selection attached to this user turn. */
  videoContext?: VideoSelectionContext | null;
  /**
   * The Admin -> Infra Video Studio switch (`video-studio/availability.ts`), read by the caller
   * before the turn. Only `true` turns it on: absent or false withholds the `video_studio` server
   * and tools, the editable-timeline guide and any selected canvas, and tells the agent there is
   * no Video tab. Server-derived like the other facts here, never from the user's prompt.
   */
  videoStudioEnabled?: boolean;
  runtimeCapabilityPrompt?: string;
  /** Server-derived subscription context; descriptive only, never authorization. */
  docsPlanId?: DocsPlanId;
  /** Server-derived proof that this Cursor route can carry the image-only ImageGen MCP. */
  cursorImagegenAvailable?: boolean;
  /**
   * Where the turn runs (`runtime/runtime-backend-selection.ts`). A runtime that cannot start a
   * Studio MCP bundle gets neither the server nor its tools. Absent keeps host/Vercel delivery.
   */
  runtimeBackendKind?: RuntimeBackendKind;
  memoryBroker?: MemoryBrokerCapability | null;
  /** Present only for a persisted current turn that explicitly authorized project transfer. */
  transferBroker?: TransferBrokerCapability | null;
  env?: Record<string, string | undefined>;
}

const BASE_ALLOWED_TOOLS = [
  "mcp__memory__memory.save",
  "mcp__memory__memory.list",
  "mcp__memory__memory.update",
  "mcp__memory__memory.delete",
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "Bash",
  "WebSearch",
  "WebFetch",
  "Task",
  // Planning tools. claude-agent-sdk 0.3.x retired the `TodoWrite` snapshot tool
  // in favour of the accumulate-by-id Task tools; SDK sessions no longer register
  // `TodoWrite` (verified against 0.3.156 init tool list).
  "TaskCreate",
  "TaskUpdate",
  "TaskGet",
  "TaskList",
  ...SOMIC_STUDIO_PLAN_TOOL_NAMES,
  "mcp__imagegen__generate_image",
  "mcp__imagegen__edit_image",
  "mcp__imagegen__generate_video",
  ...SOMIC_APP_RUNTIME_TOOL_NAMES,
  ...PROJECT_FILE_SYNC_ALLOWED_TOOLS,
  // Read-only project tree: the root agent on every provider can map a project
  // file/folder the user names to its row. The mutating organize tools stay
  // declared per agent (see `file-organizer.yaml`).
  ...PROJECT_FILE_TREE_READ_ALLOWED_TOOLS,
  ...SOMIC_SITE_MANAGEMENT_TOOL_NAMES,
] as const;

const STANDALONE_IMAGE_TOOL_NAMES = ["mcp__imagegen__generate_image", "mcp__imagegen__edit_image"] as const;

const STANDALONE_VIDEO_TOOL_NAMES = ["mcp__imagegen__generate_video"] as const;

/** Every tool the `video_studio` MCP server exposes: the canvas tools and `video_generate_shot`. */
const VIDEO_STUDIO_TOOL_PREFIX = `mcp__${VIDEO_STUDIO_MCP_SERVER}__`;

const isVideoStudioTool = (tool: string): boolean => tool.startsWith(VIDEO_STUDIO_TOOL_PREFIX);

/**
 * Told to the root, and to a specialist that owns Video Studio tools, while the Admin -> Infra
 * switch is off. It replaces the editable-timeline guide and wins over the `remotion-video` skill's
 * "Editable Studio timeline" section: without the Video tab, a timeline cannot be opened or edited.
 */
const VIDEO_STUDIO_OFF_PROMPT = `Video Studio is switched off (Admin -> Infra): there is no Video tab or timeline for the user. Do not create or edit \`video/composition.json\`, call \`mcp__video_studio__*\` tools, or tell the user to open a Video tab; this overrides the remotion-video skill's "Editable Studio timeline" section. If asked for an editable video, say plainly that Video Studio is unavailable right now.`;

// The former `EXPLICIT_STANDALONE_IMAGE_OUTCOME_PROMPT` lived here and was
// pushed only when a prompt classifier decided the user had asked for a
// standalone image. Its advice was correct but its delivery was not: the same
// rules apply to every image call, and an App owns the contract for its own
// operation. The text now lives in the imagegen tool descriptions
// (`tools/mcp-imagegen.ts`), so it arrives with the tool instead of with a
// guess about what the user meant.

const CURSOR_STANDALONE_IMAGE_UNAVAILABLE_PROMPT = `Standalone image generation is unavailable for this turn:
- This Cursor runtime did not receive Studio's image-only ImageGen MCP policy.
- Do not claim that an image was created or edited, and do not invent an output path.
- Report the missing image tool truthfully. Do not retry, change providers, or fall back to a native provider.`;

// A production error family that is an expectation mismatch, not a tool bug:
// the agent burns several retries on `git status`/`git log` discovering a fact
// the runtime already knows. It was unconditional while Studio never
// git-initialized a project workspace anywhere in the product; a repo-backed
// workspace ends that, so `workspaceEnvironmentDisclosure` below now picks
// whichever of the two statements the workspace actually supports.
//
// It states the fact, not a prohibition: an agent that deliberately runs
// `git init` for a project it is building is doing something legitimate, and
// the evidence here only supports "there is no repository yet".
const WORKSPACE_ENVIRONMENT_DISCLOSURE =
  'Workspace environment: this project workspace is not a git repository — it has no `.git` directory, so git commands that need an existing repository fail with "fatal: not a git repository" until one is created.';

const MEMORY_RUNTIME_PROMPT_AVAILABLE = `Personal Memory is available in this chat through the server-provided Memory tools. When the user explicitly asks Studio, in any language, to remember, update, or delete a fact, call the corresponding Memory tool and verify its successful result before claiming that the Memory mutation succeeded. Never claim a save, update, or delete succeeded without a successful tool result.`;

const MEMORY_RUNTIME_PROMPT_UNAVAILABLE = `Personal Memory tools are unavailable in this chat. Do not claim that a Memory save, update, or delete succeeded. When the user asks you to remember, update, or forget something about them, explain that personal Memory is unavailable here and tell them where it works: saved Memory is used only in chats inside one of their own private projects, so they can ask there or add, edit, or delete the item themselves in Account Settings → Memory.`;

// The line above was unconditional, which was correct while Studio never
// git-initialized a workspace. A repo-backed workspace makes it false, and a
// false runtime fact costs exactly what the true one saved: the agent believes
// the statement over the filesystem and stops trying.
const WORKSPACE_REPOSITORY_DISCLOSURE =
  "Workspace environment: this project workspace is a git repository — it has a `.git` directory, so ordinary git commands work here.";

/**
 * Which of the two statements is true for this workspace.
 *
 * Scope, stated plainly: this reads the HOST workspace, which is the runtime
 * workspace itself only on the host lane. On Vercel the agent works in a
 * non-persistent sandbox and `.git` is excluded from the file bridge in both
 * directions, so no clone ever reaches this path — and none survives to the
 * next turn either. The predicate is therefore correct on Vercel as well; its
 * input simply happens to be constant there. A persistent runtime that keeps a
 * clone runtime-side is the one case this cannot yet see.
 *
 * Unreadable means "no proof of a repository", so the turn keeps the statement
 * that has been right in production rather than asserting the new one.
 */
export function workspaceEnvironmentDisclosure(cwdPath: string | undefined): string {
  if (!cwdPath) return WORKSPACE_ENVIRONMENT_DISCLOSURE;
  try {
    return existsSync(join(cwdPath, ".git")) ? WORKSPACE_REPOSITORY_DISCLOSURE : WORKSPACE_ENVIRONMENT_DISCLOSURE;
  } catch {
    return WORKSPACE_ENVIRONMENT_DISCLOSURE;
  }
}

const SUBAGENT_RUNTIME_CAPABILITY_POINTER =
  "Runtime preflight: this subagent has no Bash tool; do not assume or request optional binaries. Delegate command execution to a Bash-enabled agent that received the worker preflight.";

const AGENT_DOCS_PACK: AgentDocsPack | undefined = (() => {
  try {
    return parseAgentDocsPack(packJson);
  } catch {
    console.warn("[agent-docs] generated pack is invalid; omitting Studio Docs from agent turns");
    return undefined;
  }
})();

const MCP_SERVER_SCRIPTS = {
  browser: "src/tools/mcp-browser.ts",
  imagegen: "src/tools/mcp-imagegen.ts",
  [MEMORY_MCP_SERVER]: "src/tools/mcp-memory.ts",
  [TRANSFER_MCP_SERVER]: "src/tools/mcp-projects.ts",
  deploy: "src/tools/mcp-deploy.ts",
  quality: "src/tools/mcp-quality.ts",
  templates: "src/tools/mcp-templates-rag.ts",
  project_files: "src/tools/mcp-project-files.ts",
  [SITE_MANAGEMENT_MCP_SERVER]: "src/tools/mcp-site-management.ts",
  [APP_RUNTIME_MCP_SERVER]: "src/tools/mcp-app-runtime.ts",
  [STUDIO_DOCS_MCP_SERVER]: "src/tools/mcp-studio-docs.ts",
  [STUDIO_PLAN_MCP_SERVER]: "src/tools/mcp-studio-plan.ts",
  [VIDEO_STUDIO_MCP_SERVER]: "src/tools/mcp-video-studio.ts",
} as const;

const MCP_SERVER_ORDER = [
  "browser",
  "imagegen",
  MEMORY_MCP_SERVER,
  TRANSFER_MCP_SERVER,
  "deploy",
  "quality",
  "templates",
  PROJECT_FILES_MCP_SERVER,
  SITE_MANAGEMENT_MCP_SERVER,
  APP_RUNTIME_MCP_SERVER,
  STUDIO_DOCS_MCP_SERVER,
  STUDIO_PLAN_MCP_SERVER,
  VIDEO_STUDIO_MCP_SERVER,
] as const;

type RuntimeMcpServers = NonNullable<SdkOptions["mcpServers"]>;

/**
 * The canonical Studio MCP inventory. Every delivery boundary keys off this one
 * type so a new server cannot be added here and silently forgotten downstream.
 */
export type KnownMcpServer = keyof typeof MCP_SERVER_SCRIPTS;

/** The same inventory as values, for totality checks at a delivery boundary. */
export const KNOWN_MCP_SERVERS: readonly KnownMcpServer[] = Object.freeze([...MCP_SERVER_ORDER]);
type ResolvedRuntimeCapabilityContext = RuntimeCapabilityContext & {
  /** Studio servers this turn's runtime cannot start: no server, tool grant or prompt section for them. */
  runtimeUnavailableServers: ReadonlySet<KnownMcpServer>;
  videoStudioEnabled: boolean;
  imagegenMcpAvailable: boolean;
  standaloneImageToolsAvailable: boolean;
  editableTimelineGuide?: string;
};

export async function loadRuntimeCapabilityConfig(
  context: RuntimeCapabilityContext,
): Promise<AgentRuntimeCapabilityConfig> {
  // Pure agentic loop: every turn ships the full subagent roster + skill set +
  // MCP toolbox. The model decides which tools to use based on the prompt.
  // Prior versions used an intent classifier (`/\b(website|landing|...)\b/i`)
  // that gate-kept tools per prompt — a pipeline approach in disguise that
  // produced "imagegen tool not available in this session" surprises when
  // sarcastic-website-about-X routed past the designer agent.
  const workerRoot = resolve(context.workerRoot ?? process.cwd());
  const resolved = resolveRuntimeCapabilityContext({ ...context, workerRoot });
  if (resolved.videoContext && !resolved.taskId) {
    throw new Error("Native Video Studio canvas mode requires a task-scoped runtime.");
  }
  const agents = await loadCanonicalAgents(join(workerRoot, "src/agent/capabilities/agents"));
  // The guide tells the agent to build a timeline for the Video tab: only while that tab exists
  // and this runtime can start the server that edits it.
  if (
    resolved.videoStudioEnabled &&
    context.projectId &&
    !resolved.runtimeUnavailableServers.has(VIDEO_STUDIO_MCP_SERVER)
  ) {
    try {
      // One shipped recipe serves the handbook and every root provider, so a
      // turn that never opens the remotion-video handbook still has it.
      resolved.editableTimelineGuide = await readFile(
        join(workerRoot, "src/agent/capabilities/skills/remotion-video/editable-timeline.md"),
        "utf-8",
      );
    } catch {
      // Optional authoring reference I/O must not abort an unrelated project turn.
      console.warn("[video-studio] editable timeline guide unavailable; continuing without optional guidance");
    }
  }
  return context.provider === "claude" ? claudeRuntimeConfig(agents, resolved) : codexRuntimeConfig(agents, resolved);
}

/** @deprecated Use loadRuntimeCapabilityConfig with provider field. Kept for backwards-compatible test stubs. */
export function runtimeConfigFromAgents(
  agents: readonly CanonicalAgent[],
  context: RuntimeCapabilityContext,
): AgentRuntimeCapabilityConfig {
  return codexRuntimeConfig(agents, resolveRuntimeCapabilityContext(context));
}

/**
 * Both derived facts are server-owned. `imagegenMcpAvailable` is the runtime's
 * proof that this turn will actually receive the imagegen MCP; the standalone
 * image tools additionally require that no native Video Studio canvas is
 * selected, because that validated selection routes media work to the canvas
 * tools instead. Neither reads the user's prompt.
 */
function resolveRuntimeCapabilityContext(context: RuntimeCapabilityContext): ResolvedRuntimeCapabilityContext {
  const runtimeUnavailableServers = runtimeUnavailableMcpServers(context.runtimeBackendKind, KNOWN_MCP_SERVERS);
  const imagegenMcpAvailable =
    !runtimeUnavailableServers.has("imagegen") &&
    (context.provider !== "cursor" || context.cursorImagegenAvailable === true);
  // Fail closed: only an explicit `true` turns Video Studio on, and a selected canvas means
  // nothing while it is off, so a stale selection never routes media work to a canvas.
  // A runtime that cannot start the canvas server cannot edit a selected canvas either.
  const videoStudioEnabled = context.videoStudioEnabled === true;
  const videoContext =
    videoStudioEnabled && !runtimeUnavailableServers.has(VIDEO_STUDIO_MCP_SERVER) ? context.videoContext : null;
  return {
    ...context,
    runtimeUnavailableServers,
    // A broker for a server the runtime cannot start grants nothing the agent can call.
    memoryBroker: runtimeUnavailableServers.has(MEMORY_MCP_SERVER) ? null : context.memoryBroker,
    transferBroker: runtimeUnavailableServers.has(TRANSFER_MCP_SERVER) ? null : context.transferBroker,
    videoStudioEnabled,
    videoContext,
    standaloneImageToolsAvailable: !videoContext && imagegenMcpAvailable,
    imagegenMcpAvailable,
  };
}

function claudeRuntimeConfig(
  agents: readonly CanonicalAgent[],
  context: ResolvedRuntimeCapabilityContext,
): AgentRuntimeCapabilityConfig {
  // Subagents declare which MCP servers they need; the SDK's `AgentDefinition.mcpServers`
  // inline-Record form does not reliably spawn stdio processes (Sonnet/Opus never see
  // `mcp__*` tools in their catalog when only the inline form is used). The reliable
  // path is to register every requested server at the top level and let each subagent
  // reference it by string name — the SDK then guarantees process startup before turn 1.
  const requestedServers = new Set<string>();
  requestedServers.add(MEMORY_MCP_SERVER);
  if (context.transferBroker) requestedServers.add(TRANSFER_MCP_SERVER);
  for (const agent of agents) {
    for (const server of agent.mcpServers) requestedServers.add(server);
  }
  requestedServers.add(PROJECT_FILES_MCP_SERVER);
  requestedServers.add(SITE_MANAGEMENT_MCP_SERVER);
  requestedServers.add(APP_RUNTIME_MCP_SERVER);
  if (AGENT_DOCS_PACK) requestedServers.add(STUDIO_DOCS_MCP_SERVER);
  requestedServers.add(STUDIO_PLAN_MCP_SERVER);
  if (context.videoStudioEnabled && (context.videoContext || context.projectId)) {
    requestedServers.add(VIDEO_STUDIO_MCP_SERVER);
  }
  // A specialist's own video_studio server request is withheld with the switch off.
  if (!context.videoStudioEnabled) requestedServers.delete(VIDEO_STUDIO_MCP_SERVER);
  return {
    provider: "claude",
    allowedTools: rootAllowedTools(context),
    mcpServers: mcpServersFromNames([...requestedServers], context),
    skills: "all",
    agents: programmaticAgentsForClaude(agents, context),
    settingSources: ["project"],
    permissionMode: "acceptEdits",
    runtimeCapabilityPrompt: withRootRuntimePrompts(context),
  };
}

function codexRuntimeConfig(
  agents: readonly CanonicalAgent[],
  context: ResolvedRuntimeCapabilityContext,
): AgentRuntimeCapabilityConfig {
  const allowedTools = new Set<string>(BASE_ALLOWED_TOOLS);
  if (!context.memoryBroker) {
    for (const tool of BASE_ALLOWED_TOOLS) if (tool.startsWith("mcp__memory__")) allowedTools.delete(tool);
  }
  if (AGENT_DOCS_PACK) {
    for (const tool of SOMIC_STUDIO_DOCS_TOOL_NAMES) allowedTools.add(tool);
  }
  const requestedServers = new Set<string>();
  requestedServers.add(MEMORY_MCP_SERVER);
  if (context.transferBroker) {
    requestedServers.add(TRANSFER_MCP_SERVER);
    allowedTools.add(TRANSFER_MCP_TOOL_NAME);
  }

  // Provider parity (§73 Fix B): Codex has no per-subagent tool scoping — the project_files
  // MCP server exposes exactly the tools present in allowedTools (see adapter's
  // allowedMcpToolNamesForServer). Excluding the organize tools here left the file-organizer
  // subagent unable to call create_folder/move_files/… even though its `.codex/agents` role
  // lists them, so Files organize was impossible on Codex. Grant them; the destructive limits
  // (soft-delete, empty-folders-only) are enforced server-side in agent-project-file-organize.
  for (const agent of agents) {
    for (const tool of agent.tools) {
      if (!context.memoryBroker && tool.startsWith("mcp__memory__")) continue;
      if (isWithheldProjectFileTool(tool, context)) continue;
      allowedTools.add(tool);
    }
    for (const server of agent.mcpServers) requestedServers.add(server);
  }
  requestedServers.add(PROJECT_FILES_MCP_SERVER);
  requestedServers.add(SITE_MANAGEMENT_MCP_SERVER);
  requestedServers.add(APP_RUNTIME_MCP_SERVER);
  if (AGENT_DOCS_PACK) requestedServers.add(STUDIO_DOCS_MCP_SERVER);
  requestedServers.add(STUDIO_PLAN_MCP_SERVER);
  if (context.videoStudioEnabled && (context.videoContext || context.projectId)) {
    requestedServers.add(VIDEO_STUDIO_MCP_SERVER);
  }
  // A specialist's own video_studio server request is withheld with the switch off.
  if (!context.videoStudioEnabled) requestedServers.delete(VIDEO_STUDIO_MCP_SERVER);

  applyRootMediaToolAvailability(allowedTools, context);

  return {
    provider: context.provider,
    allowedTools: withoutToolsOfUnavailableServers(allowedTools, context.runtimeUnavailableServers),
    mcpServers: mcpServersFromNames([...requestedServers], context),
    settingSources: ["project"],
    permissionMode: "acceptEdits",
    // Claude gets specialists as SDK agents and Codex as the agent roles its CLI
    // loads from CODEX_HOME; Cursor's pinned CLI has no channel Studio may write,
    // so its roster rides the root prompt. OpenCode receives no roster (#3888).
    runtimeCapabilityPrompt: [
      withRootRuntimePrompts(context),
      context.provider === "cursor" ? cursorSpecialistRosterPrompt(agents) : "",
    ]
      .filter(Boolean)
      .join("\n\n"),
  };
}

/**
 * The SDK `AgentDefinition.model` value that runs a subagent on the main model — the one
 * the user picked for the turn. Omitting `model` is weaker: the pinned SDK documents
 * "'inherit' uses the main model; if omitted, uses the default subagent model when one is
 * configured, else the main model", so a configured default subagent model could move
 * delegated work off the user's pick.
 */
const CLAUDE_SUBAGENT_INHERITS_MAIN_MODEL = "inherit";

function programmaticAgentsForClaude(
  agents: readonly CanonicalAgent[],
  context: ResolvedRuntimeCapabilityContext,
): Record<string, AgentDefinition> {
  const out: Record<string, AgentDefinition> = {};
  for (const agent of agents) {
    if (agent.effort && !supportsClaudeEffortModel(agent.models.claude)) {
      throw new Error(`Canonical agent "${agent.name}" effort requires an explicit Claude Opus or Fable model`);
    }
    // Reference top-level mcpServers by string name. AgentMcpServerSpec accepts
    // `string` (top-level reference) or inline Record; the string form is what
    // actually wires the running stdio process to the subagent's tool catalog.
    const mcpServers = agent.mcpServers.filter(
      (name): name is KnownMcpServer =>
        isKnownMcpServer(name) &&
        !context.runtimeUnavailableServers.has(name) &&
        (name !== MEMORY_MCP_SERVER || Boolean(context.memoryBroker)) &&
        (name !== VIDEO_STUDIO_MCP_SERVER || context.videoStudioEnabled),
    );
    out[agent.name] = {
      description: agent.description,
      prompt: withRuntimeCapabilityPrompt(agent.prompt, subagentRuntimePrompt(agent, context)),
      tools: subagentAllowedTools(agent.tools, context),
      mcpServers,
      skills: [...(SUBAGENT_SKILL_MAP[agent.name] ?? [])],
      // Canonical agents ship no pin, so delegated work runs on the model the user picked
      // instead of a hardcoded generation that silently drifts behind the picker.
      model: agent.models.claude ?? CLAUDE_SUBAGENT_INHERITS_MAIN_MODEL,
      ...(agent.maxTurns !== undefined ? { maxTurns: agent.maxTurns } : {}),
      ...(agent.effort !== undefined ? { effort: agent.effort } : {}),
    };
  }
  return out;
}

function rootAllowedTools(context: ResolvedRuntimeCapabilityContext): string[] {
  const allowedTools = new Set<string>(BASE_ALLOWED_TOOLS);
  if (!context.memoryBroker) {
    for (const tool of BASE_ALLOWED_TOOLS) if (tool.startsWith("mcp__memory__")) allowedTools.delete(tool);
  }
  if (context.transferBroker) allowedTools.add(TRANSFER_MCP_TOOL_NAME);
  if (AGENT_DOCS_PACK) {
    for (const tool of SOMIC_STUDIO_DOCS_TOOL_NAMES) allowedTools.add(tool);
  }
  applyRootMediaToolAvailability(allowedTools, context);
  return withoutToolsOfUnavailableServers(allowedTools, context.runtimeUnavailableServers);
}

function applyRootMediaToolAvailability(allowedTools: Set<string>, context: ResolvedRuntimeCapabilityContext): void {
  // Both standalone generators live on the imagegen MCP server, so an unavailable
  // imagegen removes them outright. Video Studio is a separate server: keep its grant
  // below reachable, so it never depends on imagegen availability.
  if (!context.imagegenMcpAvailable) removeStandaloneVideoTools(allowedTools);
  if (!context.standaloneImageToolsAvailable) removeStandaloneImageTools(allowedTools);
  if (!context.videoStudioEnabled) {
    // Switch off: no video_studio tool of either kind. A project turn keeps no standalone
    // generator either (its canonical shot tool was the replacement), as with the switch on.
    for (const tool of [...allowedTools]) if (isVideoStudioTool(tool)) allowedTools.delete(tool);
    if (context.projectId) removeStandaloneVideoTools(allowedTools);
    return;
  }
  if (context.projectId) {
    for (const tool of SOMIC_CANONICAL_VIDEO_STUDIO_TOOL_NAMES) allowedTools.add(tool);
    for (const tool of SOMIC_VIDEO_STUDIO_TOOL_NAMES) allowedTools.delete(tool);
    removeStandaloneVideoTools(allowedTools);
    return;
  }
  if (!context.videoContext) {
    for (const tool of SOMIC_VIDEO_STUDIO_TOOL_NAMES) allowedTools.delete(tool);
    for (const tool of SOMIC_CANONICAL_VIDEO_STUDIO_TOOL_NAMES) allowedTools.delete(tool);
    return;
  }
  for (const tool of SOMIC_VIDEO_STUDIO_TOOL_NAMES) allowedTools.add(tool);
  // A selected canvas owns media work. The generic paid generator is removed
  // outright; there is no prompt phrasing that re-grants it.
  removeStandaloneVideoTools(allowedTools);
}

/** An organize tool the project_files server does not offer in this turn's tree mode. */
function isWithheldProjectFileTool(tool: string, context: ResolvedRuntimeCapabilityContext): boolean {
  return withheldProjectFileOrganizeTools(context.projectFilesTreeMode ?? "files").some(
    (name) => tool === `mcp__${PROJECT_FILES_MCP_SERVER}__${name}`,
  );
}

/**
 * Told to the root when this turn's tree mode withholds organize tools: the
 * root (classic or thin) has the shell that makes those changes in the tree.
 */
function projectFilesTreeModePrompt(context: ResolvedRuntimeCapabilityContext): string | undefined {
  const withheld = withheldProjectFileOrganizeTools(context.projectFilesTreeMode ?? "files");
  if (withheld.length === 0) return undefined;
  const folderLifecycle = withheld.includes(PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFolder)
    ? " A folder delete or restore is reported to the user as unavailable here, never done with the shell."
    : "";
  return `Project tree: this project's Files shows its shared project tree, so ${withheld.join(", ")} are not offered in this turn. Make approved project folder creations, moves and renames in the project tree with the shell; Files shows the tree.${folderLifecycle}`;
}

function subagentAllowedTools(tools: readonly string[], context: ResolvedRuntimeCapabilityContext): string[] {
  const allowed = tools.filter((tool) => {
    if (!context.memoryBroker && tool.startsWith("mcp__memory__")) return false;
    if (isWithheldProjectFileTool(tool, context)) return false;
    if (!context.videoStudioEnabled && isVideoStudioTool(tool)) return false;
    if (context.projectId && (SOMIC_VIDEO_STUDIO_TOOL_NAMES as readonly string[]).includes(tool)) return false;
    if (
      (!context.imagegenMcpAvailable || context.videoContext || context.projectId) &&
      (STANDALONE_VIDEO_TOOL_NAMES as readonly string[]).includes(tool)
    ) {
      return false;
    }
    return !(
      !context.standaloneImageToolsAvailable && (STANDALONE_IMAGE_TOOL_NAMES as readonly string[]).includes(tool)
    );
  });
  if (
    context.videoStudioEnabled &&
    context.projectId &&
    tools.some((tool) => (SOMIC_VIDEO_STUDIO_TOOL_NAMES as readonly string[]).includes(tool))
  ) {
    allowed.push(...SOMIC_CANONICAL_VIDEO_STUDIO_TOOL_NAMES);
  }
  return withoutToolsOfUnavailableServers(allowed, context.runtimeUnavailableServers);
}

function removeStandaloneImageTools(tools: Set<string>): void {
  for (const tool of STANDALONE_IMAGE_TOOL_NAMES) tools.delete(tool);
}

function removeStandaloneVideoTools(tools: Set<string>): void {
  for (const tool of STANDALONE_VIDEO_TOOL_NAMES) tools.delete(tool);
}

function subagentRuntimePrompt(agent: CanonicalAgent, context: ResolvedRuntimeCapabilityContext): string | undefined {
  const runtimeCapabilityPrompt = context.runtimeCapabilityPrompt?.trim();
  const parts = [
    runtimeCapabilityPrompt
      ? agent.tools.includes("Bash")
        ? runtimeCapabilityPrompt
        : SUBAGENT_RUNTIME_CAPABILITY_POINTER
      : "",
  ];
  // The root learns this from the App runtime prompt, which a sub-agent never sees.
  if (agent.tools.includes("Bash")) parts.push(BASH_STOP_PROCESS_RULE);
  parts.push(
    runtimeUnavailableToolsNotice(
      agent.mcpServers.filter((server) => context.runtimeUnavailableServers.has(server as KnownMcpServer)),
    ) ?? "",
  );
  if (!context.videoStudioEnabled) {
    if (agent.tools.some(isVideoStudioTool)) parts.push(VIDEO_STUDIO_OFF_PROMPT);
  } else if (context.projectId && agent.name === "motion-designer") {
    parts.push(context.editableTimelineGuide ?? "");
  } else if (!context.projectId && context.videoContext) {
    parts.push(formatVideoSelectionContext(context.videoContext).join("\n"));
  }
  const combined = parts.filter(Boolean).join("\n\n");
  return combined || undefined;
}

function withRuntimeCapabilityPrompt(prompt: string, runtimeCapabilityPrompt: string | undefined): string {
  const trimmed = runtimeCapabilityPrompt?.trim();
  if (!trimmed) return prompt;
  return `${trimmed}\n\n${prompt}`;
}

function mcpServersFromNames(names: readonly string[], context: ResolvedRuntimeCapabilityContext): RuntimeMcpServers {
  const unknown = names.filter((name) => !isKnownMcpServer(name));
  if (unknown.length > 0) {
    throw new Error(`Unknown MCP server in v2 capabilities: ${unknown.join(", ")}`);
  }

  const requested = new Set(names as KnownMcpServer[]);
  const eager = eagerMcpServers(requested, context);
  const workerRoot = resolve(context.workerRoot ?? process.cwd());
  const servers: RuntimeMcpServers = {};

  for (const name of MCP_SERVER_ORDER) {
    if (!requested.has(name)) continue;
    if (context.runtimeUnavailableServers.has(name)) continue;
    if (name === "imagegen" && !context.imagegenMcpAvailable) continue;
    if (name === MEMORY_MCP_SERVER && !context.memoryBroker) continue;
    if (name === TRANSFER_MCP_SERVER && !context.transferBroker) continue;
    servers[name] = {
      type: "stdio",
      command: "bun",
      args: ["run", join(workerRoot, MCP_SERVER_SCRIPTS[name])],
      env: mcpEnvForServer(name, context),
      alwaysLoad: eager.has(name),
    };
  }

  return servers;
}

function eagerMcpServers(
  requested: ReadonlySet<KnownMcpServer>,
  context: ResolvedRuntimeCapabilityContext,
): ReadonlySet<KnownMcpServer> {
  if (context.provider !== "claude") {
    const eager = new Set(requested);
    if (!context.standaloneImageToolsAvailable) eager.delete("imagegen");
    return eager;
  }

  // imagegen is deliberately not eager on Claude. It stays requested and
  // discoverable; the SDK starts it on first use. It used to be eager-started
  // whenever a prompt classifier guessed the user wanted an image, which made
  // process startup depend on prompt wording.
  return new Set<KnownMcpServer>([
    "browser",
    PROJECT_FILES_MCP_SERVER,
    SITE_MANAGEMENT_MCP_SERVER,
    STUDIO_DOCS_MCP_SERVER,
    STUDIO_PLAN_MCP_SERVER,
    VIDEO_STUDIO_MCP_SERVER,
  ]);
}

function mcpEnvForServer(name: KnownMcpServer, context: ResolvedRuntimeCapabilityContext): Record<string, string> {
  const sourceEnv = context.env ?? process.env;
  const env: Record<string, string> = {};
  if (context.cwdPath) {
    env.SOMIC_TASK_CWD = context.cwdPath;
  }
  if (name === "browser") {
    copyEnv(env, sourceEnv, "CHROMIUM_PATH");
  }
  if (name === "imagegen") {
    // BROKER-ONLY, FAIL CLOSED. The real OpenRouter key is deliberately NOT
    // forwarded here.
    //
    // Paid media generation is bounded by the team allowlist (migration 272) at
    // `sandbox/proxy/openrouter-image-admission.ts`, which can only see a call
    // that goes through the host broker. Handing this subprocess the real key
    // would let it reach OpenRouter directly, and nothing downstream could stop
    // a forbidden model: the MCP tool takes a per-call `model` argument, so
    // pinning the default models below would not bound it either.
    //
    // Every provider already rebuilds this entry rather than consuming it: the
    // sandbox mappers (`providers/sandbox-mcp.ts`, `providers/opencode/
    // sandbox-env.ts`) substitute a per-sandbox proxy token and rewrite
    // `OPENROUTER_BASE_URL` to the broker, and the Cursor registry
    // (`providers/cursor/mcp-registry.ts`) *refuses* an entry whose key is not
    // a scoped broker token. So no caller loses anything by this; a runtime
    // that somehow spawned imagegen un-brokered now fails closed with the
    // bundle's own "OPENROUTER_API_KEY environment variable is required"
    // instead of quietly spending on an un-checked model.
    //
    // Only the model *names* cross: the broker reads them back to keep the
    // in-sandbox default aligned with the host, and a name is not a credential.
    copyEnv(env, sourceEnv, "IMAGE_GEN_MODEL");
    copyEnv(env, sourceEnv, "VIDEO_GEN_MODEL");
  }
  if (name === MEMORY_MCP_SERVER) {
    const broker = context.memoryBroker;
    if (broker) {
      env.MEMORY_BROKER_URL = broker.url;
      env.MEMORY_BROKER_TOKEN = broker.token;
      env.MEMORY_MUTATION_GRANT = broker.mutationGrant;
    }
  }
  if (name === TRANSFER_MCP_SERVER) {
    const broker = context.transferBroker;
    if (broker) {
      env.TRANSFER_BROKER_URL = broker.url;
      env.TRANSFER_BROKER_TOKEN = broker.token;
    }
  }
  if (name === "quality" && context.cwdPath) {
    env.RUN_ARTIFACTS_DIR = context.cwdPath;
  }
  if (name === "templates") {
    env.RAG_TEMPLATES_RUN_ID = context.sessionId;
    env.RAG_TEMPLATES_PHASE = context.phase ?? "agent_turn";
    env.RAG_TEMPLATES_ROLE = "agent";
  }
  if (name === PROJECT_FILES_MCP_SERVER && context.projectFilesTreeMode && context.projectFilesTreeMode !== "files") {
    env[PROJECT_FILES_TREE_MODE_ENV] = context.projectFilesTreeMode;
  }
  if (name === PROJECT_FILES_MCP_SERVER || name === SITE_MANAGEMENT_MCP_SERVER) {
    env.SOMIC_SESSION_ID = context.sessionId;
    if (context.taskId) env.SOMIC_TASK_ID = context.taskId;
    if (context.messageId) env.SOMIC_MESSAGE_ID = context.messageId;
    copyEnv(env, sourceEnv, "DATABASE_URL");
  }
  if (name === APP_RUNTIME_MCP_SERVER) {
    env.SOMIC_SESSION_ID = context.sessionId;
    if (context.cwdPath) env.SOMIC_TASK_CWD = context.cwdPath;
    copyEnv(env, sourceEnv, "DATABASE_URL");
    copyEnv(env, sourceEnv, "SANDBOX_PROXY_PUBLIC_BASE_URL");
  }
  if (name === STUDIO_DOCS_MCP_SERVER && context.docsPlanId) {
    env.SOMIC_DOCS_PLAN = context.docsPlanId;
  }
  if (name === VIDEO_STUDIO_MCP_SERVER) {
    env.SOMIC_SESSION_ID = context.sessionId;
    // Team scoping for save_video_studio_composition: the server resolves the
    // task's team from SOMIC_TASK_ID and refuses cross-team video projects.
    if (context.taskId) env.SOMIC_TASK_ID = context.taskId;
    copyEnv(env, sourceEnv, "DATABASE_URL");
    copyEnv(env, sourceEnv, "REDIS_URL");
  }
  return env;
}

function withRootRuntimePrompts(context: ResolvedRuntimeCapabilityContext): string {
  // A section that teaches a server's tools rides only with a server this runtime can start;
  // the runtime notice below names the ones it cannot.
  const runs = (server: KnownMcpServer) => !context.runtimeUnavailableServers.has(server);
  const parts = [
    context.runtimeCapabilityPrompt?.trim(),
    context.videoStudioEnabled ? context.editableTimelineGuide?.trim() : VIDEO_STUDIO_OFF_PROMPT,
    runs(APP_RUNTIME_MCP_SERVER) ? APP_RUNTIME_PROMPT : undefined,
    context.projectOnDrive ? undefined : workspaceEnvironmentDisclosure(context.cwdPath),
    // Ungated: its folder rule ("never done with the shell") matters most where the
    // project_files tools are missing.
    projectFilesTreeModePrompt(context),
    runs(SITE_MANAGEMENT_MCP_SERVER) ? SITE_MANAGEMENT_PROMPT : undefined,
    runs(MEMORY_MCP_SERVER)
      ? context.memoryBroker
        ? MEMORY_RUNTIME_PROMPT_AVAILABLE
        : MEMORY_RUNTIME_PROMPT_UNAVAILABLE
      : undefined,
    runtimeUnavailableToolsNotice(context.runtimeUnavailableServers),
  ];
  // A truthful capability notice, bound to the server-derived availability fact
  // rather than to a guess about what the user asked for. This Cursor route
  // genuinely has no imagegen MCP, whatever the turn turns out to be about. A
  // runtime that cannot start imagegen at all is covered by the runtime notice.
  if (context.provider === "cursor" && runs("imagegen") && !context.imagegenMcpAvailable) {
    parts.push(CURSOR_STANDALONE_IMAGE_UNAVAILABLE_PROMPT);
  }
  if (AGENT_DOCS_PACK && runs(STUDIO_DOCS_MCP_SERVER)) {
    try {
      parts.push(buildAgentDocsDigest(AGENT_DOCS_PACK, context.docsPlanId));
    } catch {
      // Product documentation is optional reference data; malformed generated
      // bytes must not abort an unrelated agent turn.
      console.warn("[agent-docs] digest build failed; continuing without the optional product-knowledge prompt");
    }
  }
  parts.push(STUDIO_PRODUCT_QUESTIONS_PROMPT);
  return parts.filter(Boolean).join("\n\n");
}

function copyEnv(target: Record<string, string>, source: Record<string, string | undefined>, key: string): void {
  const value = source[key];
  if (typeof value === "string" && value.length > 0) target[key] = value;
}

function isKnownMcpServer(name: string): name is KnownMcpServer {
  return Object.hasOwn(MCP_SERVER_SCRIPTS, name);
}
