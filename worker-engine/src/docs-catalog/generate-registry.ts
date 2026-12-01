import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCatalogText } from "./catalog";
import { buildPublicRegistry, serializePublicRegistry } from "./registry";

export const DOCS_CATALOG_RELATIVE_PATH = "docs-content/capability-catalog.yaml";
export const DOCS_REGISTRY_RELATIVE_PATH = "docs-content/capabilities.json";

export type GenerateRegistryOptions = {
  check: boolean;
  catalogPath: string;
  outputPath: string;
  repoRoot: string;
  now: Date;
};

export type GenerateRegistryResult = {
  status: "clean" | "drift" | "written";
  expectedBytes: string;
};

export async function generateRegistry(options: GenerateRegistryOptions): Promise<GenerateRegistryResult> {
  const source = await readFile(options.catalogPath, "utf8");
  const catalog = await parseCatalogText(source, {
    repoRoot: options.repoRoot,
    now: options.now,
  });
  const expectedBytes = serializePublicRegistry(buildPublicRegistry(catalog));

  if (options.check) {
    let currentBytes: string | undefined;
    try {
      currentBytes = await readFile(options.outputPath, "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    return {
      status: currentBytes === expectedBytes ? "clean" : "drift",
      expectedBytes,
    };
  }

  await writeFile(options.outputPath, expectedBytes);
  return { status: "written", expectedBytes };
}

async function main(): Promise<void> {
  const args = Bun.argv.slice(2);
  const unknownArgs = args.filter((arg) => arg !== "--check");
  if (unknownArgs.length > 0) {
    throw new Error(`UNKNOWN_ARGUMENT: ${unknownArgs.join(", ")}`);
  }

  const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const check = args.includes("--check");
  const result = await generateRegistry({
    check,
    catalogPath: resolve(repoRoot, DOCS_CATALOG_RELATIVE_PATH),
    outputPath: resolve(repoRoot, DOCS_REGISTRY_RELATIVE_PATH),
    repoRoot,
    now: new Date(),
  });

  if (result.status === "drift") {
    console.error(
      `DOCS_REGISTRY_DRIFT: ${DOCS_REGISTRY_RELATIVE_PATH} does not match the canonical catalog. Run bun run docs:build-registry.`,
    );
    process.exitCode = 1;
    return;
  }
  console.log(
    result.status === "clean"
      ? `Registry is current: ${DOCS_REGISTRY_RELATIVE_PATH}`
      : `Wrote ${DOCS_REGISTRY_RELATIVE_PATH}`,
  );
}

if (import.meta.main) {
  await main();
}
