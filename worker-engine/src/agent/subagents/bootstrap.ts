import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { AgentProviderId } from "../../shared/types/events.ts";
import { isSkillMarkdownPath, rewriteProviderSkillCommandPaths } from "../capabilities/provider-skill-paths.ts";
import { writeFileAt, writeFileExclusiveAt } from "../directory-fd.ts";
import { loadCanonicalAgents } from "./capability-loader.ts";
import { codexAgentRoleFileName, generateCodexAgents, renderCodexAgent } from "./generate-codex.ts";

export async function bootstrapSubagents(root = process.cwd()): Promise<{ written: string[] }> {
  return installWorkspaceCapabilities(root, root);
}

export async function installWorkspaceCapabilities(
  workspaceRoot: string,
  workerRoot = process.cwd(),
): Promise<{ written: string[] }> {
  const agents = await loadCanonicalAgents(join(workerRoot, "src/agent/capabilities/agents"));
  // Claude uses programmatic agents via SDK `agents` option — no .claude/agents/*.md files needed.
  const written = [...(await generateCodexAgents(agents, join(workspaceRoot, ".codex/agents")))];
  await copySkills(
    join(workerRoot, "src/agent/capabilities/skills"),
    join(workspaceRoot, ".claude/skills"),
    "claude",
    written,
  );
  await copySkills(
    join(workerRoot, "src/agent/capabilities/skills"),
    join(workspaceRoot, ".codex/skills"),
    "codex",
    written,
  );
  await copySkills(
    join(workerRoot, "src/agent/capabilities/skills"),
    join(workspaceRoot, ".opencode/skills"),
    "opencode",
    written,
  );
  return { written };
}

export async function installWorkspaceCapabilitiesAtFd(
  workspaceFd: number,
  workerRoot = process.cwd(),
): Promise<{ written: string[] }> {
  return writeWorkspaceCapabilitiesAtFd(workspaceFd, workerRoot, writeFileExclusiveAt);
}

export async function refreshWorkspaceCapabilitiesAtFd(
  workspaceFd: number,
  workerRoot = process.cwd(),
): Promise<{ written: string[] }> {
  return writeWorkspaceCapabilitiesAtFd(workspaceFd, workerRoot, writeFileAt);
}

async function writeWorkspaceCapabilitiesAtFd(
  workspaceFd: number,
  workerRoot: string,
  writeCapabilityFile: typeof writeFileExclusiveAt,
): Promise<{ written: string[] }> {
  const agents = await loadCanonicalAgents(join(workerRoot, "src/agent/capabilities/agents"));
  const written: string[] = [];
  for (const agent of agents) {
    const path = `.codex/agents/${codexAgentRoleFileName(agent.name)}`;
    writeCapabilityFile(workspaceFd, path, renderCodexAgent(agent));
    written.push(path);
  }
  for (const provider of ["claude", "codex", "opencode"] as const) {
    const sourceRoot = join(workerRoot, "src/agent/capabilities/skills");
    for (const sourcePath of await listRegularFiles(sourceRoot)) {
      const sourceRelative = relative(sourceRoot, sourcePath).split(sep).join("/");
      const destination = `.${provider}/skills/${sourceRelative}`;
      const bytes = await readFile(sourcePath);
      const output = isSkillMarkdownPath(sourcePath)
        ? rewriteProviderSkillCommandPaths(bytes.toString("utf-8"), provider)
        : bytes;
      writeCapabilityFile(workspaceFd, destination, output);
      written.push(destination);
    }
  }
  return { written };
}

async function listRegularFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...(await listRegularFiles(path)));
    else if (entry.isFile()) files.push(path);
    else throw new Error(`capability source contains an unsupported entry: ${path}`);
  }
  return files;
}

async function copySkills(
  srcRoot: string,
  destRoot: string,
  provider: AgentProviderId,
  written: string[],
): Promise<void> {
  await mkdir(destRoot, { recursive: true });
  await cp(srcRoot, destRoot, { recursive: true, force: true });
  await rewriteSkillTree(destRoot, provider);
  written.push(destRoot);
}

async function rewriteSkillTree(root: string, provider: AgentProviderId): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const abs = join(root, entry.name);
    if (entry.isDirectory()) {
      await rewriteSkillTree(abs, provider);
      continue;
    }
    if (!entry.isFile() || !isSkillMarkdownPath(entry.name)) continue;
    const raw = await readFile(abs, "utf-8");
    const rewritten = rewriteProviderSkillCommandPaths(raw, provider);
    if (rewritten !== raw) await writeFile(abs, rewritten, "utf-8");
  }
}

if (import.meta.main) {
  const result = await bootstrapSubagents();
  console.log(`Generated ${result.written.length} provider capability paths`);
}
