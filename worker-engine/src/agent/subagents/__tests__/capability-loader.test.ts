import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCanonicalAgents } from "../capability-loader.ts";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("loadCanonicalAgents process cache", () => {
  test("coalesces and reuses one canonical agent snapshot per resolved root", async () => {
    const root = await createAgentRoot("alpha");

    const [first, concurrent] = await Promise.all([loadCanonicalAgents(root), loadCanonicalAgents(root)]);
    await writeAgent(root, "beta");
    const cached = await loadCanonicalAgents(root);

    expect(concurrent).toBe(first);
    expect(cached).toBe(first);
    expect(cached.map((agent) => agent.name)).toEqual(["alpha"]);
  });

  test("evicts a failed load so a corrected canonical root can retry", async () => {
    const root = await mkdtemp(join(tmpdir(), "somic-canonical-agents-missing-"));
    tempRoots.push(root);
    const agentsRoot = join(root, "agents");

    await expect(loadCanonicalAgents(agentsRoot)).rejects.toThrow();
    await mkdir(agentsRoot);
    await writeAgent(agentsRoot, "recovered");

    expect((await loadCanonicalAgents(agentsRoot)).map((agent) => agent.name)).toEqual(["recovered"]);
  });
});

describe("loadCanonicalAgents per-agent limits", () => {
  test("parses validated maxTurns and named effort values", async () => {
    const root = await createAgentRoot("bounded", ["maxTurns: 2", "effort: high"]);

    expect((await loadCanonicalAgents(root))[0]).toMatchObject({
      name: "bounded",
      maxTurns: 2,
      effort: "high",
    });
  });

  test.each(["0", "-1", "1.5", "9007199254740992", "many"])("rejects invalid maxTurns value %s", async (maxTurns) => {
    const root = await createAgentRoot(`invalid-${maxTurns}`, [`maxTurns: ${maxTurns}`]);

    await expect(loadCanonicalAgents(root)).rejects.toThrow("maxTurns must be a positive safe integer");
  });

  test("rejects unknown effort values", async () => {
    const root = await createAgentRoot("invalid-effort", ["effort: extreme"]);

    await expect(loadCanonicalAgents(root)).rejects.toThrow("effort must be one of low, medium, high, xhigh, or max");
  });
});

async function createAgentRoot(name: string, extraTopLevel: readonly string[] = []): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "somic-canonical-agents-"));
  tempRoots.push(root);
  await writeAgent(root, name, extraTopLevel);
  return root;
}

async function writeAgent(root: string, name: string, extraTopLevel: readonly string[] = []): Promise<void> {
  await writeFile(
    join(root, "agent.yaml"),
    [
      `name: ${name}`,
      `description: ${name} description`,
      ...extraTopLevel,
      "prompt: |",
      `  ${name} prompt`,
      "models:",
      "  claude: sonnet",
      "tools: [Read]",
      "mcp_servers: []",
      "",
    ].join("\n"),
  );
}
