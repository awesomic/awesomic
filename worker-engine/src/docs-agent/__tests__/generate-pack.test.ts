import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCS_PILOT_CAPABILITY_IDS } from "../../docs-catalog/pilot";
import { generateAgentDocsPack } from "../generate-pack";
import { parseAgentDocsPack } from "../pack";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("agent docs pack generator", () => {
  test("writes deterministic bytes and check mode is read-only", async () => {
    const repoRoot = join(process.cwd(), "..");
    const root = await mkdtemp(join(tmpdir(), "agent-docs-pack-"));
    temporaryRoots.push(root);
    const outputPath = join(root, "agent-pack.json");
    const options = {
      repoRoot,
      catalogPath: join(repoRoot, "docs-content/capability-catalog.yaml"),
      pagesRoot: join(repoRoot, "docs-content/pages/capabilities"),
      outputPath,
    };

    expect((await generateAgentDocsPack({ ...options, check: false })).status).toBe("written");
    const expected = await readFile(outputPath, "utf8");
    expect(parseAgentDocsPack(JSON.parse(expected)).documents).toHaveLength(DOCS_PILOT_CAPABILITY_IDS.length);
    expect((await generateAgentDocsPack({ ...options, check: true })).status).toBe("clean");
    expect(await readFile(outputPath, "utf8")).toBe(expected);

    await writeFile(outputPath, "stale\n");
    expect((await generateAgentDocsPack({ ...options, check: true })).status).toBe("drift");
    expect(await readFile(outputPath, "utf8")).toBe("stale\n");
  });
});
