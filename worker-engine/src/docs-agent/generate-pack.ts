import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCatalogText, REQUIRED_CAPABILITY_IDS } from "../docs-catalog/catalog";
import { buildPublicRegistry } from "../docs-catalog/registry";
import { type DocsPageSource, parseDocsContentSources } from "../docs-site/content";
import { buildAgentDocsPack, serializeAgentDocsPack } from "./pack";

export const AGENT_DOCS_PACK_RELATIVE_PATH = "worker-engine/src/docs-agent/generated/agent-pack.json";
const AGENT_DOCS_CATALOG_VALIDATION_EPOCH_MS = Date.parse("2026-11-25T00:00:00.000Z");

export type GenerateAgentDocsPackOptions = {
  check: boolean;
  repoRoot: string;
  catalogPath: string;
  pagesRoot: string;
  outputPath: string;
};

export type GenerateAgentDocsPackResult = {
  status: "clean" | "drift" | "written";
  expectedBytes: string;
};

export class AgentDocsGenerateError extends Error {
  constructor(readonly code: "AGENT_DOCS_SOURCE_INVALID" | "AGENT_DOCS_WRITE_FAILED") {
    super(code);
    this.name = "AgentDocsGenerateError";
  }
}

async function readSource(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    throw new AgentDocsGenerateError("AGENT_DOCS_SOURCE_INVALID");
  }
}

export async function generateAgentDocsPack(
  options: GenerateAgentDocsPackOptions,
): Promise<GenerateAgentDocsPackResult> {
  const repoRoot = resolve(options.repoRoot);
  const catalog = await parseCatalogText(await readSource(options.catalogPath), {
    repoRoot,
    now: new Date(AGENT_DOCS_CATALOG_VALIDATION_EPOCH_MS),
  });
  const registry = buildPublicRegistry(catalog);
  const sources: DocsPageSource[] = await Promise.all(
    REQUIRED_CAPABILITY_IDS.map(async (id) => ({
      path: `docs-content/pages/capabilities/${id}.md`,
      source: await readSource(join(options.pagesRoot, `${id}.md`)),
    })),
  );
  const pages = parseDocsContentSources(sources, registry);
  const expectedBytes = serializeAgentDocsPack(buildAgentDocsPack(pages, registry));

  if (options.check) {
    let current: string | undefined;
    try {
      current = await readFile(options.outputPath, "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw new AgentDocsGenerateError("AGENT_DOCS_SOURCE_INVALID");
      }
    }
    return { status: current === expectedBytes ? "clean" : "drift", expectedBytes };
  }

  try {
    await mkdir(dirname(options.outputPath), { recursive: true });
    await writeFile(options.outputPath, expectedBytes);
  } catch {
    throw new AgentDocsGenerateError("AGENT_DOCS_WRITE_FAILED");
  }
  return { status: "written", expectedBytes };
}

async function main(): Promise<void> {
  const args = Bun.argv.slice(2);
  if (args.some((arg) => arg !== "--check")) throw new AgentDocsGenerateError("AGENT_DOCS_SOURCE_INVALID");
  const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const result = await generateAgentDocsPack({
    check: args.includes("--check"),
    repoRoot,
    catalogPath: join(repoRoot, "docs-content/capability-catalog.yaml"),
    pagesRoot: join(repoRoot, "docs-content/pages/capabilities"),
    outputPath: join(repoRoot, AGENT_DOCS_PACK_RELATIVE_PATH),
  });
  if (result.status === "drift") {
    console.error("AGENT_DOCS_PACK_DRIFT: run bun run docs:build-agent-pack.");
    process.exitCode = 1;
    return;
  }
  console.log(result.status === "clean" ? "Agent docs pack is current." : "Wrote agent docs pack.");
}

if (import.meta.main) await main();
