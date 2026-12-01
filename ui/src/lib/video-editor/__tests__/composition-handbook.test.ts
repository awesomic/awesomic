import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { parseCompositionDoc } from "../composition-doc";

const workerRoot = new URL("../../../../../worker-engine/", import.meta.url);
const paths = [
  "src/agent/capabilities/skills/remotion-video/SKILL.md",
  ".claude/skills/remotion-video/SKILL.md",
  ".codex/skills/remotion-video/SKILL.md", // Cursor consumes the Codex copy.
  ".opencode/skills/remotion-video/SKILL.md",
] as const;

describe("editable video handbook", () => {
  for (const path of paths) {
    test(`${path} teaches a valid native text/shape timeline before standalone rendering`, async () => {
      const handbook = await readFile(new URL(path, workerRoot), "utf8");
      const nativeStart = handbook.indexOf("## Editable Studio timeline");
      const standaloneStart = handbook.indexOf("## Standalone Remotion workflow");
      expect(nativeStart).toBeGreaterThan(0);
      expect(standaloneStart).toBeGreaterThan(nativeStart);
      const native = handbook.slice(nativeStart, standaloneStart);
      expect(native).toContain("video/composition.json");
      expect(native).toContain("Read the existing document first");
      expect(native).toContain("editable-timeline.md");
      const guide = await readFile(new URL(path.replace("SKILL.md", "editable-timeline.md"), workerRoot), "utf8");
      const canonical = await readFile(
        new URL(paths[0].replace("SKILL.md", "editable-timeline.md"), workerRoot),
        "utf8",
      );
      expect(guide).toBe(canonical);
      const example = /```json\n([\s\S]*?)\n```/.exec(guide)?.[1];
      expect(example).toBeDefined();
      const parsed = parseCompositionDoc(example ?? "");
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) throw new Error(parsed.error);
      expect(parsed.doc.composition.tracks).toHaveLength(2);
      expect(
        Object.values(parsed.doc.composition.items)
          .map((item) => item.type)
          .sort(),
      ).toEqual(["solid", "text"]);
      for (const track of parsed.doc.composition.tracks) {
        for (const id of track.items) expect(parsed.doc.composition.items[id]?.id).toBe(id);
      }
    });
  }
});
