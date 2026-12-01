/**
 * Every provider copy of every skill, derived from the filesystem.
 *
 * Nine hand-written suites cover nine skills out of twenty-five. That shape
 * cannot see the gap it leaves: a skill added without its own suite is
 * unchecked from the day it appears, and a skill copy that drifts in one
 * provider tree stays green until someone notices. The repository's own rule
 * asks for parity across provider skill copies with a cross-copy test; a list
 * of nine is not that test.
 *
 * The set of skills and the set of provider trees are both read at runtime, so
 * this fails the day a new skill or a new tree lands without its copies.
 *
 * The contract is parity AFTER the command-path rewrite, not byte equality.
 * `rewriteProviderSkillCommandPaths` is the shipped transform: a provider copy
 * legitimately says `.claude/skills/...` where the canonical tree says
 * `.codex/skills/...`, and `remotion-video` is a live example — its three
 * copies differ only in those paths. Asserting raw bytes would either fail on
 * that skill or force the rewrite out of the product; asserting the rewrite's
 * output checks the thing that actually has to hold.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { isSkillMarkdownPath, rewriteProviderSkillCommandPaths } from "../provider-skill-paths.ts";

const WORKER_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const CANONICAL_SKILLS_DIR = join(WORKER_ROOT, "src/agent/capabilities/skills");

/** Provider trees that carry their own copy, and the id whose rewrite produced it. */
const PROVIDER_TREES: ReadonlyArray<{ dir: string; provider: AgentProviderId }> = [
  { dir: ".codex", provider: "codex" },
  { dir: ".claude", provider: "claude" },
  { dir: ".opencode", provider: "opencode" },
];

function skillNames(): string[] {
  return readdirSync(CANONICAL_SKILLS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function readSkill(dir: string, skill: string): string | null {
  try {
    return readFileSync(join(dir, skill, "SKILL.md"), "utf8");
  } catch {
    return null;
  }
}

describe("skill parity across every provider copy", () => {
  test("the canonical tree is non-empty, so an empty read cannot pass this suite vacuously", () => {
    // Without this, a mistyped path would make every loop below iterate zero
    // times and report success. Operational skills ship in every edition; the
    // open-source copy has no craft handbooks, so the count alone is no guard.
    expect(skillNames()).toEqual(expect.arrayContaining(["artifact-planning", "workspace-safety"]));
  });

  test("every canonical skill exists in every provider tree", () => {
    const missing: string[] = [];
    for (const skill of skillNames()) {
      for (const { dir } of PROVIDER_TREES) {
        if (readSkill(join(WORKER_ROOT, dir, "skills"), skill) === null) missing.push(`${dir}/${skill}`);
      }
    }

    expect(missing).toEqual([]);
  });

  test("every provider copy equals the canonical text with that provider's command paths", () => {
    // Reported as a list rather than a per-copy assertion so one drifted skill
    // names itself instead of stopping the sweep at the first failure.
    const drifted: string[] = [];
    for (const skill of skillNames()) {
      const canonical = readSkill(CANONICAL_SKILLS_DIR, skill);
      if (canonical === null) throw new Error(`canonical skill ${skill} has no SKILL.md`);
      for (const { dir, provider } of PROVIDER_TREES) {
        const copy = readSkill(join(WORKER_ROOT, dir, "skills"), skill);
        if (copy !== rewriteProviderSkillCommandPaths(canonical, provider)) drifted.push(`${dir}/${skill}`);
      }
    }

    expect(drifted).toEqual([]);
  });

  test("no provider tree carries a canonical command path it should have rewritten", () => {
    // The rewrite is a string replace, so a copy that was hand-edited rather
    // than regenerated can keep a `.codex/` path in a `.claude/` tree. That
    // reads as a working instruction and points the agent at a file its own
    // tree does not have.
    const leaked: string[] = [];
    for (const skill of skillNames()) {
      for (const { dir, provider } of PROVIDER_TREES) {
        if (provider === "codex") continue;
        const copy = readSkill(join(WORKER_ROOT, dir, "skills"), skill);
        if (copy?.includes("/.codex/skills/")) leaked.push(`${dir}/${skill}`);
      }
    }

    expect(leaked).toEqual([]);
  });

  test("recognizes the skill markdown paths this parity walk relies on", () => {
    // `isSkillMarkdownPath` decides which files the runtime rewrites at all, so
    // a change there silently narrows what this suite is checking.
    expect(isSkillMarkdownPath("SKILL.md")).toBe(true);
    expect(isSkillMarkdownPath("site-management/SKILL.md")).toBe(true);
    expect(isSkillMarkdownPath("site-management/reference.md")).toBe(false);
  });
});
