import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACT_IFRAME_SANDBOX } from "../artifact-iframe-sandbox";

describe("ARTIFACT_IFRAME_SANDBOX", () => {
  it("does not allow generated artifacts to submit forms or open popups", () => {
    expect(ARTIFACT_IFRAME_SANDBOX.split(/\s+/)).toEqual(["allow-scripts"]);
  });

  it("is used by canvas artifact preview renderers", () => {
    const root = process.cwd();
    const sources = [
      "src/components/canvas/preview-renderers/HtmlPreview.tsx",
      "src/components/canvas/preview-renderers/LegacyArtifactPreview.tsx",
    ].map((path) => readFileSync(join(root, path), "utf8"));

    for (const source of sources) {
      expect(source).toContain("ARTIFACT_IFRAME_SANDBOX");
      expect(source).not.toContain("allow-forms");
      expect(source).not.toContain("allow-popups");
    }
  });
});
