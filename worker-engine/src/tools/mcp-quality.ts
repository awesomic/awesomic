/**
 * MCP Quality Scoring Tool Server.
 * Provides agents with HTML quality scoring for generated landing pages.
 *
 * Tools:
 * - score_html: score a generated HTML file for quality metrics
 * - read_file: read artifact file contents (for HTML inspection)
 *
 * Run: bun run src/tools/mcp-quality.ts
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { createStudioMcpServer, guidedToolInput } from "../agent/capabilities/tool-argument-guide.ts";
import { listWorkspaceFiles } from "../agent/workspace.ts";
import { findMissingLocalAssetRefs, type HtmlPageForAudit } from "../shared/html-asset-refs.ts";
import {
  buildLandingQualityReceipt,
  collectLandingDependencyEntries,
  landingPagePathSchema,
  qualityWorkspaceRoot,
} from "./landing-quality-receipt.ts";
import { mcpToolErrorPayload } from "./mcp-tool-error.ts";
import { scoreCloneFidelity, scoreHtml } from "./quality-scorer.ts";
import { resolveWorkspacePath } from "./workspace-path.ts";

const HTML_PAGE_RE = /\.html?$/i;
/**
 * Mechanically verify every local asset the generated pages reference actually
 * exists on disk. Returns human-readable "path (referenced by page)" entries
 * for any that don't — folded into the quality gate as a blocking signal so the
 * agent regenerates/repaths before the page can pass. Fails open (returns [])
 * if the workspace can't be read, so an audit hiccup never breaks the gate.
 */
async function auditMissingAssets(workspaceDir: string): Promise<string[]> {
  try {
    const files = await listWorkspaceFiles(workspaceDir);
    const existing = new Set(files.map((f) => f.path));
    const pages: HtmlPageForAudit[] = [];
    for (const file of files) {
      if (!HTML_PAGE_RE.test(file.path)) continue;
      pages.push({
        path: file.path,
        html: await readFile(join(workspaceDir, file.path), "utf-8"),
      });
    }
    const missing = findMissingLocalAssetRefs(pages, existing);
    const transitive = await Promise.all(
      pages.map((page) => collectLandingDependencyEntries(workspaceDir, page.path, page.html)),
    );
    const directMissing = new Set(missing.map((entry) => entry.resolved));
    const entries = new Set([
      ...missing.map((m) => `${m.resolved} (referenced by ${m.page})`),
      ...transitive
        .flat()
        .filter((entry) => entry.digest === "missing" && !directMissing.has(entry.path))
        .map((entry) => `${entry.path} (referenced by stylesheet)`),
    ]);
    return [...entries].sort();
  } catch (error) {
    console.error("quality asset audit failed (continuing without it):", error);
    return [];
  }
}

const server = createStudioMcpServer({
  name: "awesomic-quality",
  version: "1.0.0",
});

// Tool: score_html
server.registerTool(
  "score_html",
  {
    description:
      "Score an HTML page 0-100 with deterministic checks: HTML validity, accessibility (one h1, image alt text, form labels, lang), viewport meta, styling, image and section counts, broken local image paths, third-party placeholder images, and missing local assets. Returns the score, issues, and a landing quality receipt. " +
      "Keywords: review, QA, quality check, score the design, accessibility, a11y, broken images, placeholder, validate HTML. " +
      "Fix the issues that apply to this page before telling the user it is done, or report them when you are only reviewing.",
    inputSchema: guidedToolInput("score_html", {
      file_path: landingPagePathSchema("score a page saved in your task workspace").describe(
        'Path to the HTML file to score. Relative paths resolve against your task workspace (e.g. "index.html"); an absolute path must stay inside it.',
      ),
    }),
  },
  async ({ file_path }) => {
    try {
      const resolvedPath = await resolveWorkspacePath(file_path);
      const score = await scoreHtml(resolvedPath);
      // `scoreHtml` intentionally owns its confined, fast `<img>` heuristic.
      // The Quality tool also retains the shared full local-reference audit so
      // the active Skill can repair CSS, video, font, and other page assets in
      // this same turn. This is an observation only: it does not alter generic
      // turn settlement or publish behavior.
      const missing_local_assets = await auditMissingAssets(qualityWorkspaceRoot(resolvedPath));
      const landing_quality_receipt = await buildLandingQualityReceipt({
        workspaceRoot: qualityWorkspaceRoot(resolvedPath),
        filePath: resolvedPath,
      });
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ ...score, missing_local_assets, landing_quality_receipt }, null, 2),
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(mcpToolErrorPayload(error, "Unknown error during HTML scoring")),
          },
        ],
        isError: true,
      };
    }
  },
);

// Tool: read_file — allows quality reviewer to read HTML/artifact files
// without depending on the Agent SDK's built-in Read tool (which may be
// sandboxed to the step's CWD and unable to access sibling phase directories).
server.registerTool(
  "read_file",
  {
    description:
      "Read a file from your task workspace as UTF-8 text. " +
      "Keywords: open file, read HTML, page source, check copy, review content, proofread. " +
      "Use it to inspect generated pages for content and copy review.",
    inputSchema: guidedToolInput("read_file", {
      file_path: z
        .string()
        .describe(
          'Path to the file to read. Relative paths resolve against your task workspace (e.g. "index.html"); an absolute path must stay inside it.',
        ),
    }),
  },
  async ({ file_path }) => {
    try {
      const resolvedPath = await resolveWorkspacePath(file_path);
      const content = await readFile(resolvedPath, "utf-8");
      return {
        content: [{ type: "text" as const, text: content }],
      };
    } catch (error) {
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(mcpToolErrorPayload(error, "Unknown error reading file")) },
        ],
        isError: true,
      };
    }
  },
);

// Tool: score_clone_fidelity
server.registerTool(
  "score_clone_fidelity",
  {
    description:
      "Score 0-100 how closely a generated HTML page matches a reference site's design tokens: color palette, font families, section count, and container width, with a per-dimension breakdown. " +
      "Keywords: clone, recreate a site, match the reference, copy this design, fidelity, compare with the original. " +
      "For tokens_path, use the {domain}-design-tokens.json that browse_url saves when save_dir is set.",
    inputSchema: guidedToolInput("score_clone_fidelity", {
      file_path: z
        .string()
        .describe(
          'Path to the generated HTML file to score. Relative paths resolve against your task workspace (e.g. "index.html"); an absolute path must stay inside it.',
        ),
      tokens_path: z
        .string()
        .describe(
          'Path to the reference design-tokens.json file. Relative paths resolve against your task workspace (e.g. "reference/design-tokens.json"); an absolute path must stay inside it.',
        ),
    }),
  },
  async ({ file_path, tokens_path }) => {
    try {
      const resolvedFilePath = await resolveWorkspacePath(file_path);
      const resolvedTokensPath = await resolveWorkspacePath(tokens_path);
      const score = await scoreCloneFidelity(resolvedFilePath, resolvedTokensPath);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(score, null, 2),
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(mcpToolErrorPayload(error, "Unknown error during clone fidelity scoring")),
          },
        ],
        isError: true,
      };
    }
  },
);

// Start the server with stdio transport
async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("MCP Quality server started on stdio");
}

main().catch((error: unknown) => {
  console.error("Failed to start MCP Quality server:", error);
  process.exit(1);
});
