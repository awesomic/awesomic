/**
 * Emits the display-safe model catalog the UI consumes, and fails CI when the
 * checked-in copy has drifted from the canonical catalog.
 *
 * Same shape as the docs registry generator (src/docs-catalog/generate-registry.ts):
 * `--check` compares bytes and exits non-zero on drift instead of writing.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildUiCatalog, serializeUiCatalog } from "./ui-catalog.ts";

export const UI_MODEL_CATALOG_RELATIVE_PATH = "ui/src/lib/generated/model-catalog.json";

export interface GenerateUiCatalogOptions {
  check: boolean;
  outputPath: string;
}

export interface GenerateUiCatalogResult {
  status: "clean" | "drift" | "written";
  expectedBytes: string;
}

export async function generateUiCatalog(options: GenerateUiCatalogOptions): Promise<GenerateUiCatalogResult> {
  const expectedBytes = serializeUiCatalog(buildUiCatalog());

  if (options.check) {
    let currentBytes: string | undefined;
    try {
      currentBytes = await readFile(options.outputPath, "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    return { status: currentBytes === expectedBytes ? "clean" : "drift", expectedBytes };
  }

  await mkdir(dirname(options.outputPath), { recursive: true });
  await writeFile(options.outputPath, expectedBytes);
  return { status: "written", expectedBytes };
}

async function main(): Promise<void> {
  const args = Bun.argv.slice(2);
  const unknownArgs = args.filter((arg) => arg !== "--check");
  if (unknownArgs.length > 0) throw new Error(`UNKNOWN_ARGUMENT: ${unknownArgs.join(", ")}`);

  const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
  const result = await generateUiCatalog({
    check: args.includes("--check"),
    outputPath: resolve(repoRoot, UI_MODEL_CATALOG_RELATIVE_PATH),
  });

  if (result.status === "drift") {
    console.error(
      `MODEL_CATALOG_DRIFT: ${UI_MODEL_CATALOG_RELATIVE_PATH} does not match the canonical catalog. Run bun run models:build-catalog.`,
    );
    process.exitCode = 1;
    return;
  }
  console.log(
    result.status === "clean"
      ? `Model catalog is current: ${UI_MODEL_CATALOG_RELATIVE_PATH}`
      : `Wrote ${UI_MODEL_CATALOG_RELATIVE_PATH}`,
  );
}

if (import.meta.main) {
  await main();
}
