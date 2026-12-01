import { buildStreamUrl, type ProjectFile } from "../api/files";
import type { ProjectFolder } from "../api/folders";
import { loadPreparedAgentPreviewDocument } from "./agent-preview-assets";
import type { LazyPreviewAssetDefinition } from "./agent-preview-lazy-assets";
import { buildArtifactPreviewSrcDoc } from "./artifact-preview-html";
import { buildMarkdownArtifactHtml } from "./markdown-artifact-html";
import { resolveProjectFileForHtmlRef } from "./project-html-asset-ref";

const NO_LAZY_ASSETS: ReadonlyMap<string, LazyPreviewAssetDefinition> = new Map();

/** A prepared Files page plus the private media it loads after the frame mounts. */
export interface GeneratedArtifactPreviewDocument {
  srcDoc: string;
  /** Null for a document with no deferred media (rendered markdown). */
  documentNonce: string | null;
  lazyAssets: ReadonlyMap<string, LazyPreviewAssetDefinition>;
}

/** Prepares the first URL that yields a previewable document; rethrows the last failure. */
export async function loadFirstPreviewableDocument(
  urls: readonly string[],
  file: ProjectFile,
  assetFiles: readonly ProjectFile[],
  folders: readonly ProjectFolder[],
  fetchInit: RequestInit,
): Promise<GeneratedArtifactPreviewDocument | null> {
  let lastError: unknown = null;
  for (const url of urls) {
    try {
      const next = await loadPreviewableDocument(url, file, assetFiles, folders, fetchInit);
      if (next) return next;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  return null;
}

// Media load after the frame mounts, as in the chat preview: inlining every
// image into srcDoc multiplies a page that reuses one image across many cards
// past the srcDoc cap, even though the image itself is fetched once.
async function loadPreviewableDocument(
  url: string,
  file: ProjectFile,
  assetFiles: readonly ProjectFile[],
  folders: readonly ProjectFolder[],
  fetchInit: RequestInit,
): Promise<GeneratedArtifactPreviewDocument | null> {
  if (isMarkdownArtifact(file)) {
    const response = await fetch(url, fetchInit);
    if (!response.ok) return null;
    return {
      srcDoc: buildArtifactPreviewSrcDoc(buildMarkdownArtifactHtml(await response.text()), url, {
        heightReporter: true,
      }),
      documentNonce: null,
      lazyAssets: NO_LAZY_ASSETS,
    };
  }
  const prepared = await loadPreparedAgentPreviewDocument(url, {
    sourceUrl: url,
    fetchInit,
    resolvePrivateAssetUrl: (reference) => {
      const asset = resolveProjectFileForHtmlRef(reference, file, assetFiles, folders);
      return asset ? buildStreamUrl(asset.id) : null;
    },
  });
  return {
    srcDoc: buildArtifactPreviewSrcDoc(prepared.html, url, { heightReporter: true }),
    documentNonce: prepared.documentNonce,
    lazyAssets: prepared.lazyAssets,
  };
}

function isMarkdownArtifact(file: ProjectFile): boolean {
  const extension = file.name.toLowerCase().split(".").pop() ?? "";
  const mime = (file.mimeType ?? "").toLowerCase();
  return (
    extension === "md" || extension === "markdown" || mime.includes("markdown") || mime.startsWith("text/x-markdown")
  );
}
