import type { AgentEventEnvelope, AgentProvider } from "../api/agent-session";
import { fusionProviderOfSubagentId } from "./agent-fusion-ui";
import { type AgentPlan, isPlanningToolName } from "./agent-task-plan";
import { isSubagentEnvelope } from "./agent-transcript-groups";
import { describeConnectedAppTool } from "./connected-app-tools";
import { AgentNames, displayPaths, isAgentSpawnTool } from "./display-paths";
import { reasoningGist } from "./mobile-tool-activity";
import { assistantAvatarModel } from "./runtime-model-label";
import { isFailedToolResult, isStoppedSubAgent } from "./sub-agent-status";
import { normalizeToolActivity } from "./tool-activity";
import { safeOwnDataValue } from "./tool-payload-preview";

/** Plain-word state of one running turn for its collapsed Summary card. Presentation only. */
interface LiveActivity {
  now: string;
  last: { label: string; failed: boolean; atMs: number | null } | null;
  thought: string | null;
  agents: LiveActivityAgent[];
  plan: LiveActivityPlan | null;
}

export interface LiveActivityAgent {
  id: string;
  name: string;
  doing: string | null;
  status: "running" | "done" | "failed" | "stopped";
  atMs: number | null;
  /** True while `doing` names an open call ("Searching the code"), false once it finished. */
  busy: boolean;
  /** Who runs it, for its logo: its own provider or model, else the turn's; null when nothing says. */
  provider: AgentProvider | null;
}

export interface LiveActivityPlan {
  items: { label: string; status: "done" | "current" | "pending" }[];
  done: number;
  step: number;
  /** Index of the step under way, or -1 when every step is done. */
  current: number;
}

interface Phrase {
  active: string;
  done: string;
  failed: string;
}

type ToolUse = Extract<AgentEventEnvelope["content"], { type: "tool_use" }>;

const THOUGHT_MAX_CHARS = 280;

/**
 * Reads the envelopes the turn's Summary already owns (`collectWorkPreviewActivity`) and the
 * turn's plan. Root-agent calls make "now" and "last"; `sub_agent` events and their child rows
 * make the agents. Fusion children keep their own participant timeline and are left out.
 */
export function summarizeLiveActivity(
  envelopes: readonly AgentEventEnvelope[],
  plan: AgentPlan | null,
  compacting = false,
  /** The turn's model, for agents and work that do not name their own runtime. */
  turnModelFallback?: string,
  /**
   * What the model is doing right now by the live stream ("Thinking", "Searching the web"),
   * newer than every durable row here. It replaces only the generic line ("Getting started",
   * "Thinking"): an open call, a working agent, compaction, or a hand-off says more.
   */
  liveNow: string | null = null,
): LiveActivity {
  const results = new Map<string, { isError: boolean; atMs: number }>();
  for (const envelope of envelopes) {
    if (envelope.content.type !== "tool_result") continue;
    const result = { isError: isFailedToolResult(envelope.content), atMs: Date.parse(envelope.createdAt) };
    results.set(`${envelope.sessionId}:${envelope.content.toolUseId}`, result);
    if (envelope.parentId) results.set(`${envelope.sessionId}:${envelope.parentId}`, result);
  }
  const resultOf = (envelope: AgentEventEnvelope, tool: ToolUse) =>
    results.get(`${envelope.sessionId}:${envelope.id}`) ?? results.get(`${envelope.sessionId}:${tool.toolUseId}`);

  const agents = new Map<string, LiveActivityAgent>();
  // Named as every other chat surface names them: spawn description or prompt, never a command.
  const agentNames = new AgentNames();
  const terminal = new Set<string>();
  // A helper runs on its parent's runtime, so the turn's own model names an agent that reports none.
  let turnModel: string | undefined;
  let running: ToolUse | null = null;
  let last: LiveActivity["last"] = null;
  let thought: string | null = null;
  let started = false;
  let spawnOpen = false;
  for (const envelope of envelopes) {
    const payload = envelope.content;
    const atMs = Date.parse(envelope.createdAt);
    if (payload.type === "tool_use") agentNames.noteToolUse(payload.toolName, payload.toolUseId, payload.input);
    if (payload.type === "sub_agent") {
      // Named before any skip, so unnamed agents are numbered as every other surface numbers them.
      const name = agentNames.name(payload.subagentId, payload.agentName.trim());
      if (fusionProviderOfSubagentId(payload.subagentId)) continue;
      // A replayed `started` after the agent finished must not bring it back to life.
      if (payload.kind !== "started") terminal.add(payload.subagentId);
      else if (terminal.has(payload.subagentId)) continue;
      const previous = agents.get(payload.subagentId);
      agents.set(payload.subagentId, {
        id: payload.subagentId,
        name,
        doing: previous?.doing ?? null,
        busy: previous?.busy ?? false,
        status:
          payload.kind === "started"
            ? "running"
            : isStoppedSubAgent(payload)
              ? "stopped"
              : payload.kind === "errored"
                ? "failed"
                : "done",
        atMs: Number.isFinite(atMs) ? atMs : (previous?.atMs ?? null),
        provider:
          payload.executionProvider ??
          providerOfModel(payload.executionModel ?? payload.model) ??
          previous?.provider ??
          null,
      });
      continue;
    }
    const childOf =
      envelope.subagentId ||
      ("subagentId" in payload && typeof payload.subagentId === "string" ? payload.subagentId : null);
    const owner = childOf ? agents.get(childOf) : undefined;
    const model = "model" in payload && typeof payload.model === "string" ? payload.model : undefined;
    if (owner) {
      if (Number.isFinite(atMs)) owner.atMs = atMs;
      owner.provider ??= providerOfModel(model);
      if (payload.type === "tool_use") {
        const result = resultOf(envelope, payload);
        const phrase = phraseTool(payload);
        owner.doing = !result ? phrase.active : result.isError ? phrase.failed : phrase.done;
        owner.busy = !result;
      } else if (payload.type === "thinking") {
        owner.doing = "Thinking";
        owner.busy = true;
      }
      continue;
    }
    if (childOf) continue;
    if (model) turnModel = model;
    if (payload.type === "thinking") {
      started = true;
      const gist = reasoningGist(payload.text);
      if (gist) thought = gist.length > THOUGHT_MAX_CHARS ? `${gist.slice(0, THOUGHT_MAX_CHARS - 1).trimEnd()}…` : gist;
    } else if (payload.type === "tool_use") {
      started = true;
      const result = resultOf(envelope, payload);
      const phrase = phraseTool(payload);
      if (!result) {
        // A spawn call stays open until its agent ends; the agents list says that better.
        if (isAgentSpawnTool(payload.toolName)) spawnOpen = true;
        else running = payload;
        continue;
      }
      if (running?.toolUseId === payload.toolUseId) running = null;
      const resultAt = Number.isFinite(result.atMs) ? result.atMs : atMs;
      if (last === null || last.atMs === null || resultAt >= last.atMs)
        last = {
          label: result.isError ? phrase.failed : phrase.done,
          failed: result.isError,
          atMs: Number.isFinite(resultAt) ? resultAt : null,
        };
    }
  }

  const turnProvider = providerOfModel(turnModel ?? turnModelFallback);
  for (const agent of agents.values()) agent.provider ??= turnProvider;
  // Working agents lead, so a long list never hides the ones still running.
  const order = { running: 0, failed: 1, stopped: 2, done: 3 } as const;
  const agentList = [...agents.values()].sort((left, right) => order[left.status] - order[right.status]);
  const working = agentList.filter((agent) => agent.status === "running");
  const solo = working.length === 1 ? working[0] : undefined;
  const now = running
    ? phraseTool(running).active
    : solo
      ? solo.busy && solo.doing
        ? solo.doing
        : "An agent is working"
      : working.length > 1
        ? `${working.length} agents are working`
        : compacting
          ? "Compacting the conversation"
          : spawnOpen
            ? "Handing work to an agent"
            : (liveNow ?? (started ? "Thinking" : "Getting started"));
  return { now, last, thought, agents: agentList, plan: summarizePlan(plan) };
}

/**
 * The model of the running turn's own reply: the newest root assistant message after the last
 * user message, if it names one. A helper's or Fusion participant's message, an earlier turn's,
 * or an older reply behind a newer one never counts.
 */
export function latestAssistantModel(envelopes: readonly AgentEventEnvelope[]): string | undefined {
  for (let index = envelopes.length - 1; index >= 0; index -= 1) {
    const envelope = envelopes[index];
    const payload = envelope?.content;
    if (!envelope || payload?.type !== "message") continue;
    if (payload.role === "user") return undefined;
    if (isSubagentEnvelope(envelope)) continue;
    // The newest root reply decides; one that names no model leaves the task model to answer.
    if (payload.role === "assistant") return payload.model || undefined;
  }
  return undefined;
}

function providerOfModel(model: string | undefined): AgentProvider | null {
  return model ? assistantAvatarModel(model).provider : null;
}

function summarizePlan(plan: AgentPlan | null): LiveActivityPlan | null {
  if (!plan?.todos.length) return null;
  let currentIndex = plan.todos.findIndex((todo) => todo.status === "in_progress");
  if (currentIndex < 0) currentIndex = plan.todos.findIndex((todo) => todo.status === "pending");
  const items = plan.todos.map((todo, index) => ({
    label: displayPaths(index === currentIndex ? todo.activeForm || todo.content : todo.content),
    status:
      todo.status === "completed"
        ? ("done" as const)
        : index === currentIndex
          ? ("current" as const)
          : ("pending" as const),
  }));
  const done = items.filter((item) => item.status === "done").length;
  return { items, done, step: currentIndex < 0 ? items.length : currentIndex + 1, current: currentIndex };
}

/** The Summary's words for a tool the model just started, before its call (and input) is recorded. */
export function startedToolPhrase(toolName: string): string {
  return phraseTool({ type: "tool_use", toolName, toolUseId: "", input: undefined }).active;
}

/** Plain words for one tool call: what it is doing, what it did, how it failed. */
function phraseTool(tool: ToolUse): Phrase {
  const name = tool.toolName;
  if (isAgentSpawnTool(name))
    return { active: "Handing work to an agent", done: "Handed work to an agent", failed: "An agent didn't start" };
  if (isPlanningToolName(name))
    return { active: "Updating the plan", done: "Updated the plan", failed: "Couldn't update the plan" };
  const app = describeConnectedAppTool(name, tool.input);
  if (app) return phraseConnectedApp(app.app ? app.label : null, app.lookup);
  const activity = normalizeToolActivity(name);
  const file = fileName(stringField(tool.input, ["file_path", "filePath", "path"]));
  switch (activity.category) {
    case "command":
      return phraseCommand(stringField(tool.input, ["command", "cmd"]) ?? "");
    case "read":
      if (activity.label !== "Read file") break;
      return file
        ? { active: `Reading ${file}`, done: `Read ${file}`, failed: `Couldn't read ${file}` }
        : { active: "Reading files", done: "Read files", failed: "Couldn't read a file" };
    case "write":
      if (activity.label !== "Change file") break;
      return file
        ? { active: `Editing ${file}`, done: `Edited ${file}`, failed: `Couldn't edit ${file}` }
        : { active: "Editing files", done: "Edited files", failed: "Couldn't edit a file" };
    case "search":
      if (activity.label === "Search web")
        return { active: "Searching the web", done: "Searched the web", failed: "Web search didn't work" };
      if (activity.label === "Search project")
        return { active: "Searching the code", done: "Searched the code", failed: "Search didn't work" };
      break;
    case "glob":
      return { active: "Looking through files", done: "Looked through files", failed: "Couldn't list files" };
    case "fetch":
      if (activity.label !== "Read reference") break;
      return { active: "Reading a web page", done: "Read a web page", failed: "Couldn't open the page" };
  }
  return { active: activity.label, done: pastTense(activity.label), failed: `${activity.label} didn't work` };
}

/** A connected-app call names its app ("Used Hacker News"); a lookup that names none reads as the apps. */
function phraseConnectedApp(appName: string | null, lookup: boolean): Phrase {
  if (!appName)
    return { active: "Looking through apps", done: "Looked through apps", failed: "Couldn't reach the apps" };
  return lookup
    ? { active: `Checking ${appName}`, done: `Checked ${appName}`, failed: `Couldn't check ${appName}` }
    : { active: `Using ${appName}`, done: `Used ${appName}`, failed: `Couldn't use ${appName}` };
}

const IRREGULAR_PAST = new Map([
  ["Running", "Ran"],
  ["Making", "Made"],
  ["Writing", "Wrote"],
  ["Building", "Built"],
  ["Reading", "Read"],
  ["Finding", "Found"],
  ["Getting", "Got"],
  ["Setting", "Set"],
  ["Taking", "Took"],
  ["Copying", "Copied"],
  ["Laying", "Laid"],
  ["Sending", "Sent"],
  ["Loading", "Loaded"],
]);

/** "Creating an image" → "Created an image"; a label not led by an -ing verb stays as it is. */
function pastTense(label: string): string {
  const [first = "", ...rest] = label.split(" ");
  if (!/^[A-Z][a-z]{2,}ing$/.test(first)) return label;
  const past = IRREGULAR_PAST.get(first) ?? `${first.slice(0, -3)}ed`;
  return [past, ...rest].join(" ");
}

/** Programs that name what a command is for; only the program word counts, never its arguments. */
const COMMAND_PHRASES: readonly [RegExp, Phrase][] = [
  [
    /^(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?(?:test|e2e)|(?:bunx|npx)\s+(?:vitest|jest|playwright)|vitest|jest|pytest|playwright\s+test)\b/,
    { active: "Running the tests", done: "Ran the tests", failed: "Tests failed" },
  ],
  [
    /^(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?(?:typecheck|lint|check|preflight)|(?:bunx|npx)\s+(?:tsc|biome|eslint)|tsc|biome|eslint)\b/,
    { active: "Checking the code", done: "Checked the code", failed: "Checks found problems" },
  ],
  [
    /^(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?build|vite\s+build|make)\b/,
    { active: "Building the project", done: "Built the project", failed: "Build failed" },
  ],
  [
    /^(?:bun|npm|pnpm|yarn|pip3?)\s+(?:install|add|i)\b/,
    { active: "Installing packages", done: "Installed packages", failed: "Install failed" },
  ],
  [/^git\b/, { active: "Working with git", done: "Used git", failed: "A git command failed" }],
];

/** Reads the leading program of each step of a shell line (after `cd …`, env assignments, shell wrappers). */
function phraseCommand(command: string): Phrase {
  const inner = command.match(/^\S*\b(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/)?.[2] ?? command;
  const programs = inner
    .split(/&&|\|\||;|\|/)
    .map((part) => part.trim().replace(/^(?:[A-Z_][A-Z0-9_]*=\S*\s+)+/, ""))
    .filter((part) => part && !/^cd\b/.test(part));
  for (const [pattern, phrase] of COMMAND_PHRASES) if (programs.some((part) => pattern.test(part))) return phrase;
  return { active: "Running a command", done: "Ran a command", failed: "A command failed" };
}

function stringField(input: unknown, keys: readonly string[]): string | null {
  if (!input || typeof input !== "object") return null;
  for (const key of keys) {
    const value = safeOwnDataValue(input, key);
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

function fileName(path: string | null): string | null {
  return path?.split(/[\\/]/).filter(Boolean).at(-1)?.slice(0, 60) || null;
}

/** "12s ago", "4m ago", "2h ago" — the age of the last action. */
export function formatActivityAge(atMs: number, nowMs: number): string {
  const seconds = Math.max(0, Math.floor((nowMs - atMs) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}
