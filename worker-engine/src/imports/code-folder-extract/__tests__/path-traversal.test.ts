/**
 * Path-traversal regression for the tokens-mode extractor.
 *
 * The extractor must refuse to read files whose manifest path escapes the
 * import dir, since `payload.files[]` flows from `POST /imports` into the
 * prompt-facing token renderer.
 */

import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImportRow } from "@/shared/types/imports.ts";
import { extractCodeFolderTokens } from "../index.ts";
import { renderPromptBlock } from "../render-prompt-block.ts";

describe("extractCodeFolderTokens — path traversal regression", () => {
  test("`..` manifest paths do not leak files outside the import dir into tokens or prompt block", async () => {
    const importsRoot = await mkdtemp(join(tmpdir(), "imports-traversal-"));
    const importId = "00000000-0000-0000-0000-000000000001";
    const importDir = join(importsRoot, importId);
    await mkdir(importDir, { recursive: true });

    // Real benign file inside the import dir.
    await mkdir(join(importDir, "src"), { recursive: true });
    const realCss = `:root{--bg:#FAFAF7;--ink:#1A2B4C;}`;
    await writeFile(join(importDir, "src/index.css"), realCss, "utf-8");

    // Plant a "secret" sibling file *outside* the import dir but inside
    // importsRoot so the traversal target physically exists.
    const secretContent = "TOP-SECRET-CO-TENANT-CSS{--leaked-color:#deadbe;}";
    await writeFile(join(importsRoot, "stolen.css"), secretContent, "utf-8");

    try {
      const imp: ImportRow = {
        id: importId,
        task_id: "00000000-0000-0000-0000-000000000099",
        type: "file_folder",
        label: "evil-folder",
        payload: {
          files: [
            { path: "src/index.css", size: realCss.length },
            { path: "../stolen.css", size: secretContent.length },
          ],
        },
        size_bytes: 0,
        status: "ready",
        status_message: null,
        created_at: "2026-05-04T00:00:00.000Z",
      };

      const tokens = await extractCodeFolderTokens(imp, importsRoot);
      const block = renderPromptBlock(tokens);

      // The secret colour must NOT make it into either the tokens
      // structure or the rendered prompt block.
      const tokenJson = JSON.stringify(tokens);
      expect(tokenJson).not.toContain("deadbe");
      expect(tokenJson).not.toContain("--leaked-color");
      expect(block).not.toContain("deadbe");
      expect(block).not.toContain("--leaked-color");

      // Real file's tokens should still come through.
      expect(tokens.colors.find((c) => c.hex.toLowerCase() === "#fafaf7")).toBeTruthy();

      // Catalog should list the rejected file by name (so the agent sees
      // it was on the manifest) but with no body — verified indirectly:
      // its content never reaches the rendered output.
      const catalogPaths = tokens.catalog.map((c) => c.path);
      expect(catalogPaths).toContain("../stolen.css");
    } finally {
      await rm(importsRoot, { recursive: true, force: true });
    }
  });
});
