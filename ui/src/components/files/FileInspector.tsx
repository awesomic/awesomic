import { Suspense, useEffect, useRef, useState } from "react";
import { buildDownloadUrl, type ProjectFile, updateFile } from "@/api/files";
import { DesignMdEditor } from "@/components/design-md/DesignMdEditor";
import { FontFilePreview } from "@/components/files/FontFilePreview";
import { GeneratedArtifactPreview } from "@/components/files/GeneratedArtifactPreview";
import { HtmlFilePreview } from "@/components/files/HtmlFilePreview";
import { PdfFilePreview } from "@/components/files/PdfFilePreview";
import { Document } from "@/components/files/preview-molds/Document";
import { Raster } from "@/components/files/preview-molds/Raster";
import { Reference } from "@/components/files/preview-molds/Reference";
import { useProjectLinkOpener } from "@/hooks/use-project-link-opener";
import { lazyPage } from "@/lib/lazy-page";

const TextFileEditor = lazyPage(() =>
  import("@/components/files/TextFileEditor").then((m) => ({ default: m.TextFileEditor })),
);

import { TrashIcon } from "@/components/icons";
import {
  formatProjectFileAddedBy,
  formatProjectFileBytes,
  formatProjectFileDate,
  formatProjectFileKind,
} from "@/components/project/project-file-format";
import {
  Button,
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  Input,
} from "@/components/ui";
import { isHtmlProjectFile, isMarkdownProjectFile } from "@/lib/canvas-layout";
import { isMonacoTextFile, isPdfProjectFile } from "@/lib/file-text-preview";
import { isStoredFontFile } from "@/lib/font-preview";
import { pickPreviewMold } from "@/lib/pick-preview-mold";
import { extractDomain, guessFaviconUrl } from "@/lib/url-metadata";

export interface FileInspectorProps {
  /** The file to inspect. `null` collapses the panel. */
  file: ProjectFile | null;
  /** The WHOLE project's files, for HTML previews resolving their asset refs.
   *  Required: a list that cannot answer a ref replaces the page with an error
   *  card (#2040). */
  assetFiles: readonly ProjectFile[];
  onClose: () => void;
  onPatched?: (file: ProjectFile) => void;
  /** When false, the purpose field + DESIGN.md editor are read-only. Backend
   *  rejects the writes anyway; this stops the UI advertising capability a
   *  viewer does not have (Codex /review round-6 — 2026-04-23). */
  canEdit?: boolean;
  onRequestDelete?: (file: ProjectFile) => void;
}

function PreviewBody({
  file,
  assetFiles,
  canEdit,
  onPatched,
}: {
  file: ProjectFile;
  assetFiles: readonly ProjectFile[];
  canEdit: boolean;
  onPatched?: ((file: ProjectFile) => void) | undefined;
}) {
  // A page's link opens the linked file in Files, as a Markdown link in the Files window does.
  const openLink = useProjectLinkOpener(file.projectId, assetFiles);
  if (file.kind === "generated_artifact") {
    return <GeneratedArtifactPreview file={file} assetFiles={assetFiles} onOpenLink={openLink} className="h-96" />;
  }
  if (isHtmlProjectFile(file) && file.storagePath) {
    return <HtmlFilePreview file={file} assetFiles={assetFiles} interactive onOpenLink={openLink} className="h-96" />;
  }
  if (isMarkdownProjectFile(file) && file.storagePath) {
    return <HtmlFilePreview file={file} assetFiles={assetFiles} interactive onOpenLink={openLink} className="h-96" />;
  }
  if (isStoredFontFile(file)) {
    return <FontFilePreview file={file} />;
  }
  if (isPdfProjectFile(file)) {
    return <PdfFilePreview file={file} className="h-96" />;
  }
  if (isMonacoTextFile(file)) {
    return (
      <Suspense fallback={<div className="p-3 text-xs text-muted-foreground">Loading editor…</div>}>
        <TextFileEditor file={file} canEdit={canEdit} {...(onPatched ? { onSaved: onPatched } : {})} />
      </Suspense>
    );
  }
  const mold = pickPreviewMold(file);
  if (mold === "reference" && file.externalUrl) {
    // Backend writes OG under `metadata.og.{title,image,favicon}` (see
    // worker-engine/src/api/routes/links.ts). LinkPreviewCard's `readOg`
    // reads it correctly; the inspector was reading flat `ogTitle` /
    // `ogImage` / `favicon` and always fell through to the URL/name
    // placeholder (Codex /review round-6, 2026-04-22). Mirror the same
    // shape here so the two surfaces agree.
    const og = (file.metadata as { og?: { title?: string; image?: string; favicon?: string } } | null)?.og ?? null;
    return (
      <Reference
        url={file.externalUrl}
        title={og?.title ?? file.name}
        domain={extractDomain(file.externalUrl)}
        faviconUrl={og?.favicon ?? guessFaviconUrl(file.externalUrl)}
        ogImageUrl={og?.image ?? null}
      />
    );
  }
  if (mold === "raster" && file.storagePath) {
    return (
      <Raster src={buildDownloadUrl(file.id)} alt={file.name} filename={file.name} fit="contain" className="h-64" />
    );
  }
  return (
    <Document
      name={file.name}
      isDesignMd={file.kind === "design_md"}
      meta={<span>{formatProjectFileBytes(file.sizeBytes)}</span>}
    />
  );
}

function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
}

export function FileInspector({
  file,
  assetFiles,
  onClose,
  onPatched,
  canEdit = true,
  onRequestDelete,
}: FileInspectorProps) {
  const selectedFileId = file?.id ?? null;
  const selectedFilePurpose = file?.purpose ?? "";
  const [draftPurpose, setDraftPurpose] = useState(file?.purpose ?? "");
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Reset draft whenever the selected file changes.
  useEffect(() => {
    setDraftPurpose(selectedFileId ? selectedFilePurpose : "");
    setError(null);
    setSavedFlash(false);
  }, [selectedFileId, selectedFilePurpose]);

  // Auto-dismiss the "Saved" flash after 1.5s.
  useEffect(() => {
    if (!savedFlash) return;
    const t = setTimeout(() => setSavedFlash(false), 1500);
    return () => clearTimeout(t);
  }, [savedFlash]);

  // Delete/Backspace starts the same guarded delete flow as the visible
  // action button, but never while the user is typing. Escape and the ×
  // are handled by the Drawer — onOpenChange(false) → onClose.
  useEffect(() => {
    if (!file) return;
    const handler = (e: KeyboardEvent) => {
      if (!canEdit || !onRequestDelete || (e.key !== "Delete" && e.key !== "Backspace")) return;
      if (isTextEntryTarget(e.target)) return;
      e.preventDefault();
      onRequestDelete(file);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [file, canEdit, onRequestDelete]);

  if (!file) return null;

  const handleSave = async () => {
    if (!canEdit) return;
    const trimmed = draftPurpose.trim();
    const next = trimmed || null;
    if (next === (file.purpose ?? null)) return;
    setSaving(true);
    setError(null);
    try {
      const patched = await updateFile(file.id, { purpose: next });
      onPatched?.(patched);
      setSavedFlash(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer direction="right" open onOpenChange={(next) => !next && onClose()}>
      <DrawerContent className="data-[vaul-drawer-direction=right]:sm:max-w-md">
        <DrawerHeader>
          <DrawerTitle className="truncate" aria-label={`Inspector for ${file.name}`}>
            {file.name}
          </DrawerTitle>
          <DrawerDescription>
            {formatProjectFileKind(file)} · {formatProjectFileBytes(file.sizeBytes)}
          </DrawerDescription>
        </DrawerHeader>

        <div className="flex flex-1 flex-col gap-6 overflow-y-auto px-4 pt-2 pb-4">
          {file.kind === "design_md" ? (
            <DesignMdEditor projectId={file.projectId} canEdit={canEdit} />
          ) : (
            <PreviewBody file={file} assetFiles={assetFiles} canEdit={canEdit} onPatched={onPatched} />
          )}

          <section className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <label htmlFor="file-purpose" className="text-xs font-medium text-muted-foreground">
                Purpose
              </label>
              {savedFlash && (
                <span className="animate-fade-in text-xs text-muted-foreground" aria-live="polite">
                  Saved
                </span>
              )}
            </div>
            <Input
              id="file-purpose"
              ref={inputRef}
              value={draftPurpose}
              onChange={(e) => setDraftPurpose(e.target.value)}
              onBlur={handleSave}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  (e.target as HTMLInputElement).blur();
                }
              }}
              placeholder="moodboard, brand, reference…"
              maxLength={120}
              disabled={saving || !canEdit}
              readOnly={!canEdit}
            />
            {error && <p className="text-xs text-destructive">{error}</p>}
          </section>

          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
            <dt className="text-muted-foreground">Kind</dt>
            <dd className="text-foreground">{formatProjectFileKind(file)}</dd>
            <dt className="text-muted-foreground">Added by</dt>
            <dd className="text-foreground">{formatProjectFileAddedBy(file)}</dd>
            <dt className="text-muted-foreground">Size</dt>
            <dd className="text-foreground">{formatProjectFileBytes(file.sizeBytes)}</dd>
            <dt className="text-muted-foreground">Uploaded</dt>
            <dd className="text-foreground">{formatProjectFileDate(file.createdAt)}</dd>
            {file.mimeType && (
              <>
                <dt className="text-muted-foreground">Type</dt>
                <dd className="font-mono text-xs text-foreground">{file.mimeType}</dd>
              </>
            )}
          </dl>
        </div>

        <DrawerFooter className="flex-row items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {file.storagePath && (
              <Button asChild variant="outline" size="sm">
                <a href={buildDownloadUrl(file.id)} download={file.name}>
                  Download
                </a>
              </Button>
            )}
            {canEdit && onRequestDelete && (
              <Button
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive"
                onClick={() => onRequestDelete(file)}
              >
                <TrashIcon className="mr-1.5 size-3.5" />
                Delete
              </Button>
            )}
          </div>
          <DrawerClose asChild>
            <Button variant="outline" size="sm">
              Close
            </Button>
          </DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}
