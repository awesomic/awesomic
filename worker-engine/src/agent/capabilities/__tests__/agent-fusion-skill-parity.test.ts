import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_FUSION_PARTICIPANTS } from "../../agent-call/fusion-synthesis.ts";

const WORKER_ROOT = join(import.meta.dir, "..", "..", "..", "..");
// The same skill ships once per provider tree; editing one copy without this
// assertion silently diverges providers (AGENTS.md § Conditional gotchas).
const SKILL_COPY_PATHS = [
  "src/agent/capabilities/skills/agent-fusion/SKILL.md",
  ".claude/skills/agent-fusion/SKILL.md",
  ".codex/skills/agent-fusion/SKILL.md",
  ".opencode/skills/agent-fusion/SKILL.md",
] as const;

function readWorkerFile(relativePath: string): string {
  return readFileSync(join(WORKER_ROOT, relativePath), "utf-8");
}

describe("agent-fusion skill parity", () => {
  test("all four provider copies are byte-identical", () => {
    const [canonical, ...others] = SKILL_COPY_PATHS.map(readWorkerFile);

    for (const [index, copy] of others.entries()) {
      expect(`${SKILL_COPY_PATHS[index + 1]}:\n${copy}`).toBe(`${SKILL_COPY_PATHS[index + 1]}:\n${canonical}`);
    }
  });

  test("every copy states the runtime participant cap", () => {
    for (const path of SKILL_COPY_PATHS) {
      expect(readWorkerFile(path)).toContain(`At most ${MAX_FUSION_PARTICIPANTS} participants run.`);
    }
  });

  test("every copy keeps the anonymized-judging contract", () => {
    for (const path of SKILL_COPY_PATHS) {
      const skill = readWorkerFile(path);
      expect(skill).toContain("Judge only on content.");
      expect(skill).toContain("Refer to proposals by their letter.");
    }
  });
});
