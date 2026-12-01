import { Loader2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import type { ProjectFile } from "@/api/files";
import {
  createSitePage,
  listProjectSites,
  listSitePages,
  type ProjectSite,
  publishSite,
  type SitePage,
  updateSitePageSource,
} from "@/api/sites";
import { DocsLink } from "@/components/docs/DocsLink";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui";
import { Label } from "@/components/ui/label";
import { sitePageUrl } from "@/lib/site-link-label";
import {
  CREATE_NEW_PAGE_TARGET,
  derivePagePathFromFileName,
  derivePageTitleFromFileName,
  findProjectFileForPreviewPath,
  listPublishableHtmlFiles,
  resolveDefaultPageTarget,
} from "./project-site-page-options";
import { showSitePublishedToast } from "./project-site-publish-toast";
import { SourceFileCombobox, SourceFilePreviewLink } from "./project-site-source-file-picker";

interface ProjectSitePublishDialogProps {
  open: boolean;
  projectId: string | null;
  defaultFilePath: string | null;
  onOpenChange(open: boolean): void;
}

const EMPTY_FILES: ProjectFile[] = [];
const EMPTY_SITES: ProjectSite[] = [];
const EMPTY_PAGES: SitePage[] = [];

export function ProjectSitePublishDialog({
  open,
  projectId,
  defaultFilePath,
  onOpenChange,
}: ProjectSitePublishDialogProps) {
  const [sites, setSites] = useState<ProjectSite[]>(EMPTY_SITES);
  const [pages, setPages] = useState<SitePage[]>(EMPTY_PAGES);
  const [sourceFiles, setSourceFiles] = useState<ProjectFile[]>(EMPTY_FILES);
  const [selectedSiteId, setSelectedSiteId] = useState("");
  const [selectedFileId, setSelectedFileId] = useState("");
  const [selectedPageTarget, setSelectedPageTarget] = useState(CREATE_NEW_PAGE_TARGET);
  const [newPagePath, setNewPagePath] = useState("");
  const [loading, setLoading] = useState(false);
  const [pagesLoading, setPagesLoading] = useState(false);
  const [publishing, setPublishing] = useState(false);

  useEffect(() => {
    if (!open) {
      setPages(EMPTY_PAGES);
      return;
    }
    if (!projectId) return;
    let cancelled = false;
    // Closing the dialog stops paging through the HTML files, not just their render.
    const controller = new AbortController();
    setLoading(true);
    Promise.all([listProjectSites(projectId), listPublishableHtmlFiles(projectId, controller.signal)])
      .then(([loadedSites, publishableFiles]) => {
        if (cancelled) return;
        const defaultFile =
          findProjectFileForPreviewPath(publishableFiles, defaultFilePath) ?? publishableFiles[0] ?? null;
        const defaultSite = loadedSites.find((site) => site.status === "published") ?? loadedSites[0] ?? null;
        setSites(loadedSites);
        setSourceFiles(publishableFiles);
        setSelectedSiteId(defaultSite?.id ?? "");
        setSelectedFileId(defaultFile?.id ?? "");
        setNewPagePath(defaultFile ? derivePagePathFromFileName(defaultFile.name) : "");
      })
      .catch((err) => {
        if (!cancelled)
          toast.error(`Could not load publish targets: ${err instanceof Error ? err.message : "unknown"}`);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [defaultFilePath, open, projectId]);

  useEffect(() => {
    if (!open || !projectId || !selectedSiteId) {
      setPages(EMPTY_PAGES);
      return;
    }
    let cancelled = false;
    setPagesLoading(true);
    listSitePages(projectId, selectedSiteId)
      .then((loadedPages) => {
        if (!cancelled) setPages(loadedPages);
      })
      .catch((err) => {
        if (!cancelled) toast.error(`Could not load pages: ${err instanceof Error ? err.message : "unknown"}`);
      })
      .finally(() => {
        if (!cancelled) setPagesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, projectId, selectedSiteId]);

  const selectedFile = useMemo(
    () => sourceFiles.find((file) => file.id === selectedFileId) ?? null,
    [selectedFileId, sourceFiles],
  );

  useEffect(() => {
    if (!open || !selectedFile) return;
    setNewPagePath(derivePagePathFromFileName(selectedFile.name));
    setSelectedPageTarget(resolveDefaultPageTarget(pages, selectedFile));
  }, [open, pages, selectedFile]);

  const handlePublish = useCallback(async () => {
    if (!projectId || !selectedSiteId || !selectedFile) return;
    setPublishing(true);
    try {
      const page =
        selectedPageTarget === CREATE_NEW_PAGE_TARGET
          ? await createSitePage(projectId, selectedSiteId, {
              fileId: selectedFile.id,
              path: newPagePath.trim() || null,
              title: derivePageTitleFromFileName(selectedFile.name),
            })
          : await updateSitePageSource(projectId, selectedSiteId, selectedPageTarget, selectedFile.id);
      const result = await publishSite(projectId, selectedSiteId);
      setPages((current) => upsertPage(current, page));
      setSites((current) => current.map((site) => (site.id === result.site.id ? result.site : site)));
      showSitePublishedToast(result.publishedUrl ? sitePageUrl(result.publishedUrl, page.path) : null);
      onOpenChange(false);
    } catch (err) {
      toast.error(`Publish failed: ${err instanceof Error ? err.message : "unknown"}`);
    } finally {
      setPublishing(false);
    }
  }, [newPagePath, onOpenChange, projectId, selectedFile, selectedPageTarget, selectedSiteId]);

  const busy = loading || pagesLoading || publishing;
  const canPublish = Boolean(projectId && selectedSiteId && selectedFileId && selectedPageTarget);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg gap-0! rounded-lg border border-border bg-card p-0! shadow-lg">
        <DialogHeader className="space-y-1 border-b border-border px-6 pt-6 pb-4">
          <DialogTitle>Publish preview</DialogTitle>
          <DialogDescription>Choose the public page that should use this HTML file.</DialogDescription>
          <DocsLink topic="publish-sites" className="mt-1">
            Learn about publishing
          </DocsLink>
        </DialogHeader>

        {/* min-w-0: the dialog is a grid; without it a wide preview-link row
            widens the track and every w-full control overflows the card. */}
        <div className="flex min-w-0 flex-col gap-5 px-6 py-6">
          {sites.length > 1 && (
            <label className="flex flex-col gap-2">
              <span className="text-xs font-medium text-muted-foreground">Website</span>
              <Select value={selectedSiteId} onValueChange={setSelectedSiteId} disabled={busy}>
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Select website" />
                </SelectTrigger>
                <SelectContent>
                  {sites.map((site) => (
                    <SelectItem key={site.id} value={site.id}>
                      {site.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          )}

          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium text-muted-foreground">Source file</span>
            <SourceFileCombobox
              value={selectedFileId}
              sourceFiles={sourceFiles}
              disabled={busy || sourceFiles.length === 0}
              placeholder={loading ? "Loading HTML files…" : "Select HTML file"}
              ariaLabel="Source file"
              onChange={setSelectedFileId}
            />
            {selectedFile && <SourceFilePreviewLink file={selectedFile} sourceFiles={sourceFiles} />}
          </div>

          <label className="flex flex-col gap-2">
            <span className="text-xs font-medium text-muted-foreground">Page</span>
            <Select value={selectedPageTarget} onValueChange={setSelectedPageTarget} disabled={busy || !selectedFileId}>
              <SelectTrigger className="w-full">
                <SelectValue placeholder={pagesLoading ? "Loading pages" : "Select page"} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={CREATE_NEW_PAGE_TARGET}>Create new page</SelectItem>
                {pages.map((page) => (
                  <SelectItem key={page.id} value={page.id}>
                    {page.path}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>

          {selectedPageTarget === CREATE_NEW_PAGE_TARGET && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="preview-publish-path">Path</Label>
              <Input
                id="preview-publish-path"
                value={newPagePath}
                disabled={busy}
                placeholder="/verify-full"
                className="font-mono"
                onChange={(event) => setNewPagePath(event.target.value)}
              />
            </div>
          )}

          {!loading && sites.length === 0 && (
            <p className="text-xs text-muted-foreground">No website is attached to this project yet.</p>
          )}
          {!loading && sourceFiles.length === 0 && (
            <p className="text-xs text-muted-foreground">No HTML files are available for publishing yet.</p>
          )}
        </div>

        <DialogFooter className="px-6 pb-6">
          <Button type="button" variant="outline" disabled={publishing} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={busy || !canPublish} onClick={() => void handlePublish()}>
            {publishing && <Loader2 className="size-4 animate-spin" />}
            Publish
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function upsertPage(pages: SitePage[], page: SitePage): SitePage[] {
  if (pages.some((item) => item.id === page.id)) return pages.map((item) => (item.id === page.id ? page : item));
  if (pages.some((item) => item.path === page.path))
    return pages.map((item) => (item.path === page.path ? page : item));
  return [...pages, page];
}
