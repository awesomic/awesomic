/**
 * `.zip` renderer — bundle the run's HTML + assets into a clean codebase.
 *
 * Output structure (filenames decided by `scanArtifactsForExport`):
 *   single page          → index.html  + images/ + videos/ + README.md
 *   multi-page site      → index.html, pricing.html, ... + images/ + videos/ + README.md
 *   presentations        → slide_01.html, slide_02.html, ... + images/ + README.md
 *
 * Detection lives in `../scan.ts` (shared with pdf.ts and any future renderer).
 * Asset merging: each phase's `images/` and `videos/` subfolders mirror into
 * a single root-level `images/` and `videos/`, deduped by relative path.
 */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import JSZip from "jszip";
import { registerRenderer } from "../registry.ts";
import { type ExportArtifactScan, NoHtmlArtifactError, scanArtifactsForExport } from "../scan.ts";
import type { ExportRenderer, ExportRenderInput, ExportRenderResult } from "../types.ts";

async function listFilesRecursive(root: string, current: string = root): Promise<string[]> {
  const out: string[] = [];
  try {
    const entries = await readdir(current, { withFileTypes: true });
    for (const e of entries) {
      const abs = join(current, e.name);
      if (e.isDirectory()) {
        out.push(...(await listFilesRecursive(root, abs)));
      } else if (e.isFile()) {
        out.push(relative(root, abs));
      }
    }
  } catch {
    // Missing dir is fine — assets are optional.
  }
  return out;
}

const ASSET_SUBDIRS = ["images", "videos"] as const;

async function addAssetsToZip(zip: JSZip, sourceDirs: string[]): Promise<void> {
  const seen = new Set<string>();
  for (const phaseDir of sourceDirs) {
    for (const subdir of ASSET_SUBDIRS) {
      const assetRoot = join(phaseDir, subdir);
      const files = await listFilesRecursive(assetRoot);
      for (const rel of files) {
        const zipPath = `${subdir}/${rel.split("\\").join("/")}`;
        if (seen.has(zipPath)) continue;
        seen.add(zipPath);
        const bytes = await readFile(join(assetRoot, rel));
        zip.file(zipPath, bytes);
      }
    }
  }
}

function buildReadme(projectName: string, scan: ExportArtifactScan): string {
  const lines: string[] = [`# ${projectName}`, "", `Exported from Awesomic.`, ""];
  if (scan.kind === "landing_page") {
    lines.push("Open `index.html` in a browser to view the page.");
  } else if (scan.kind === "site") {
    const pageList = scan.entries.map((e) => `- ${e.outputName}`).join("\n");
    lines.push("Open any of the HTML files in a browser to view that page:");
    lines.push("", pageList);
  } else {
    lines.push(`This export contains ${scan.entries.length} slide(s). Open each \`slide_NN.html\` to view a slide.`);
  }
  lines.push("", "Assets live under `images/` and `videos/`. Edit the HTML/CSS as you wish.", "");
  return lines.join("\n");
}

async function renderZip(input: ExportRenderInput): Promise<ExportRenderResult> {
  const scan = await scanArtifactsForExport(input.artifactRoot, { selectedPhases: input.selectedPhases });
  if (!scan) {
    throw new NoHtmlArtifactError();
  }

  const zip = new JSZip();
  for (const entry of scan.entries) {
    if (input.signal.aborted) throw new Error("Export aborted");
    const html = await readFile(entry.htmlPath, "utf8");
    zip.file(entry.outputName, html);
  }

  await addAssetsToZip(
    zip,
    scan.entries.map((e) => e.phaseDir),
  );

  zip.file("README.md", buildReadme(input.projectName, scan));

  const bytes = await zip.generateAsync({
    type: "uint8array",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });

  // Persist under artifacts/{runId}/exports/zip.zip.
  const exportsDir = join(input.artifactRoot, "exports");
  await mkdir(exportsDir, { recursive: true });
  const filePath = join(exportsDir, "zip.zip");
  await writeFile(filePath, bytes);

  return {
    filePath,
    contentType: "application/zip",
    filename: `${input.projectName}.zip`,
    sizeBytes: bytes.byteLength,
    metadata: {
      kind: scan.kind,
      file_count: scan.entries.length,
    },
  };
}

const zipRenderer: ExportRenderer = { format: "zip", render: renderZip };

registerRenderer(zipRenderer);

export { zipRenderer };
