import { readdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

export type CanonicalAgentEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface CanonicalAgent {
  name: string;
  description: string;
  prompt: string;
  models: {
    claude?: string;
    codex?: string;
  };
  tools: string[];
  mcpServers: string[];
  maxTurns?: number;
  effort?: CanonicalAgentEffort;
}

const canonicalAgentsByRoot = new Map<string, Promise<CanonicalAgent[]>>();
const CANONICAL_AGENT_EFFORTS = new Set<CanonicalAgentEffort>(["low", "medium", "high", "xhigh", "max"]);

export function loadCanonicalAgents(
  root = join(process.cwd(), "src/agent/capabilities/agents"),
): Promise<CanonicalAgent[]> {
  const resolvedRoot = resolve(root);
  const cached = canonicalAgentsByRoot.get(resolvedRoot);
  if (cached) return cached;

  const loading = readCanonicalAgents(resolvedRoot).catch((error: unknown) => {
    if (canonicalAgentsByRoot.get(resolvedRoot) === loading) {
      canonicalAgentsByRoot.delete(resolvedRoot);
    }
    throw error;
  });
  canonicalAgentsByRoot.set(resolvedRoot, loading);
  return loading;
}

async function readCanonicalAgents(root: string): Promise<CanonicalAgent[]> {
  const files = (await readdir(root)).filter((file) => file.endsWith(".yaml")).sort();
  const agents: CanonicalAgent[] = [];
  for (const file of files) {
    const raw = await readFile(join(root, file), "utf-8");
    agents.push(parseAgentYaml(raw, basename(file, ".yaml")));
  }
  return agents;
}

function parseAgentYaml(raw: string, fallbackName: string): CanonicalAgent {
  const name = scalar(raw, "name") ?? fallbackName;
  const description = scalar(raw, "description") ?? "";
  const prompt = block(raw, "prompt") ?? "";
  const models = {
    claude: nestedScalar(raw, "models", "claude") ?? undefined,
    codex: nestedScalar(raw, "models", "codex") ?? undefined,
  };
  const tools = inlineArray(raw, "tools");
  const mcpServers = inlineArray(raw, "mcp_servers");
  const maxTurns = positiveInteger(raw, "maxTurns", name);
  const effort = namedEffort(raw, name);
  return {
    name,
    description,
    prompt,
    models,
    tools,
    mcpServers,
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

function scalar(raw: string, key: string): string | null {
  const match = raw.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  return match?.[1]?.trim() ?? null;
}

function block(raw: string, key: string): string | null {
  const lines = raw.split("\n");
  const start = lines.findIndex((line) => line.trim() === `${key}: |`);
  if (start === -1) return null;
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.length > 0 && !line.startsWith("  ")) break;
    out.push(line.replace(/^ {1,2}/, ""));
  }
  return out.join("\n").trim();
}

function inlineArray(raw: string, key: string): string[] {
  const value = scalar(raw, key);
  if (!value?.startsWith("[") || !value.endsWith("]")) return [];
  return value
    .slice(1, -1)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function nestedScalar(raw: string, section: string, key: string): string | null {
  const lines = raw.split("\n");
  const start = lines.findIndex((line) => line.trim() === `${section}:`);
  if (start === -1) return null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.length > 0 && !line.startsWith("  ")) break;
    const match = line.match(new RegExp(`^\\s{2}${key}:\\s*(.+)$`));
    if (match) return match[1]?.trim() ?? null;
  }
  return null;
}

function positiveInteger(raw: string, key: string, agentName: string): number | undefined {
  const value = scalar(raw, key);
  if (value === null) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Canonical agent "${agentName}" ${key} must be a positive safe integer`);
  }
  return parsed;
}

function namedEffort(raw: string, agentName: string): CanonicalAgentEffort | undefined {
  const value = scalar(raw, "effort");
  if (value === null) return undefined;
  if (!CANONICAL_AGENT_EFFORTS.has(value as CanonicalAgentEffort)) {
    throw new Error(`Canonical agent "${agentName}" effort must be one of low, medium, high, xhigh, or max`);
  }
  return value as CanonicalAgentEffort;
}
