import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WORKER_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const COPIES = [
  ".claude/skills/site-management/SKILL.md",
  ".codex/skills/site-management/SKILL.md",
  ".opencode/skills/site-management/SKILL.md",
  "src/agent/capabilities/skills/site-management/SKILL.md",
] as const;

describe("site-management skill parity", () => {
  test("keeps all provider copies byte-identical", () => {
    const values = COPIES.map((path) => readFileSync(join(WORKER_ROOT, path), "utf8"));
    const baseline = values[0];
    if (baseline === undefined) throw new Error("site-management skill copies are missing");
    for (const value of values.slice(1)) expect(value).toBe(baseline);
  });

  test("documents the exact safe and gated surface", () => {
    for (const path of COPIES) {
      const value = readFileSync(join(WORKER_ROOT, path), "utf8");
      for (const tool of [
        "site_status",
        "add_or_update_page",
        "set_page_source",
        "publish_site",
        "set_site_access",
        "rename_site_link",
      ]) {
        expect(value).toContain(`\`${tool}\``);
      }
      expect(value).toContain("workspace-relative `file_path`");
      expect(value).toContain("durably projects that exact current-project file");
      expect(value).toContain("`publish_root`");
      expect(value).toContain("`out`, `dist`, or `build`");
      expect(value).toContain("always call `publish_site` with `publish_root`");
      expect(value).toContain("return the site to HTML/CSS crawl mode");
      expect(value).toContain("live URL");
      expect(value).toContain("publish warnings");
      expect(value).toContain("custom domain");
      expect(value).toContain("cannot unpublish, delete pages or sites, or attach/change custom domains");
      expect(value).toContain("Never make a site public or rename its link without the user asking or agreeing");
    }
  });
});
