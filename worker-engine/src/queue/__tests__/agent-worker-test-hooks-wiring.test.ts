import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const KIT_IMPORT = /from ["']\.\/agent-worker-test-kit\.ts["']/;
const TOP_LEVEL_INSTALLER = /^installAgentWorkerTestHooks\(\);$/gm;

test("every agent-worker test kit importer installs its cleanup hook exactly once", async () => {
  const failures: string[] = [];
  const testFiles = readdirSync(import.meta.dir)
    .filter((file) => file.endsWith(".test.ts"))
    .sort();

  for (const file of testFiles) {
    const source = await Bun.file(join(import.meta.dir, file)).text();
    if (!KIT_IMPORT.test(source)) continue;

    const calls = source.match(TOP_LEVEL_INSTALLER) ?? [];
    if (calls.length !== 1) failures.push(`${file}: expected 1 top-level installer call, found ${calls.length}`);
  }

  expect(failures).toEqual([]);
});
