import { ChevronLeft, ChevronRight, Loader2, Plus, Search } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectFile } from "@/api/files";
import type { SitePage } from "@/api/sites";
import { Badge, Button, Input, InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui";
import { Label } from "@/components/ui/label";
import type { SiteHtmlFilesState } from "@/hooks/use-site-html-files";
import { AUTO_PAGE_SOURCE, filterSitePages, SITE_PAGES_PER_VIEW, sliceSitePages } from "./project-site-page-options";
import { SourceFileCombobox, SourceFilePreviewLink } from "./project-site-source-file-picker";

interface PagesSectionProps {
  pages: SitePage[];
  sourceFiles: ProjectFile[];
  sourceFilesState: SiteHtmlFilesState;
  updatingPageId: string | null;
  creatingPage: boolean;
  newPageFileId: string;
  newPagePath: string;
  onNewPageFileChange(fileId: string): void;
  onNewPagePathChange(path: string): void;
  onCreatePage(event: FormEvent<HTMLFormElement>): void;
  onUpdatePageSource(pageId: string, fileId: string): void;
}

export function ProjectSitePagesSection({
  pages,
  sourceFiles,
  sourceFilesState,
  updatingPageId,
  creatingPage,
  newPageFileId,
  newPagePath,
  onNewPageFileChange,
  onNewPagePathChange,
  onCreatePage,
  onUpdatePageSource,
}: PagesSectionProps) {
  const [query, setQuery] = useState("");
  const [viewIndex, setViewIndex] = useState(0);
  const matchingPages = useMemo(() => filterSitePages(pages, query), [pages, query]);
  const view = sliceSitePages(matchingPages, viewIndex);
  // A page added from the form lands at the end of the list; clear the search
  // and show the last view so the new row is on screen.
  const previousPageCount = useRef(pages.length);
  useEffect(() => {
    if (pages.length > previousPageCount.current) {
      setQuery("");
      setViewIndex(Number.MAX_SAFE_INTEGER);
    }
    previousPageCount.current = pages.length;
  }, [pages.length]);
  const selectedNewPageFile = sourceFiles.find((file) => file.id === newPageFileId) ?? null;
  return (
    <section className="space-y-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="text-sm font-medium text-foreground">Pages</h2>
          <p className="mt-1 text-xs text-muted-foreground">Choose which generated HTML file backs each public page.</p>
        </div>
      </div>

      <form className="rounded-lg border border-border bg-card p-3" onSubmit={onCreatePage}>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(10rem,14rem)_auto] sm:items-end">
          <div className="space-y-2">
            <Label htmlFor="new-site-page-source">Source file</Label>
            <div>
              <SourceFileCombobox
                triggerId="new-site-page-source"
                value={newPageFileId}
                sourceFiles={sourceFiles}
                disabled={creatingPage || sourceFiles.length === 0}
                placeholder={SOURCE_PICKER_PLACEHOLDER[sourceFilesState] ?? "Select HTML file"}
                ariaLabel="Select HTML file"
                onChange={onNewPageFileChange}
              />
              {selectedNewPageFile && (
                <div className="mt-2">
                  <SourceFilePreviewLink file={selectedNewPageFile} sourceFiles={sourceFiles} />
                </div>
              )}
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="new-site-page-path">Path</Label>
            <Input
              id="new-site-page-path"
              value={newPagePath}
              disabled={creatingPage}
              placeholder="/verify-full"
              className="font-mono"
              onChange={(event) => onNewPagePathChange(event.target.value)}
            />
          </div>
          <Button
            type="submit"
            className="font-normal!"
            disabled={creatingPage || !newPageFileId || sourceFiles.length === 0}
          >
            {creatingPage ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
            Add page
          </Button>
        </div>
        {sourceFilesState === "ready" && sourceFiles.length === 0 && (
          <p className="mt-2 text-xs text-muted-foreground">No generated HTML files are available yet.</p>
        )}
      </form>

      {pages.length > SITE_PAGES_PER_VIEW && (
        <InputGroup className="sm:max-w-xs">
          <InputGroupAddon>
            <Search aria-hidden />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            aria-label="Search pages"
            placeholder="Search pages"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setViewIndex(0);
            }}
          />
        </InputGroup>
      )}

      {pages.length === 0 ? (
        <p className="text-xs text-muted-foreground">No pages are attached to this site yet.</p>
      ) : matchingPages.length === 0 ? (
        <p className="text-xs text-muted-foreground">No pages match “{query.trim()}”.</p>
      ) : (
        <div className="space-y-2">
          {view.pages.map((page) => (
            <div
              key={page.id}
              className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">{page.title}</p>
                <p className="mt-0.5 truncate font-mono text-sm font-medium text-foreground">{page.path}</p>
              </div>
              <div className="flex min-w-0 flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:justify-end">
                <PageSourceSelect
                  page={page}
                  sourceFiles={sourceFiles}
                  sourceFilesState={sourceFilesState}
                  disabled={updatingPageId === page.id}
                  onUpdate={(fileId) => onUpdatePageSource(page.id, fileId)}
                />
                <Badge variant={page.status === "ready" ? "success" : "secondary"}>{page.status}</Badge>
              </div>
            </div>
          ))}
        </div>
      )}

      {view.viewCount > 1 && (
        <nav aria-label="Pages list" className="flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">
            {view.first === view.last ? view.first : `${view.first}–${view.last}`} of {matchingPages.length}
          </p>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="font-normal!"
              disabled={view.viewIndex === 0}
              onClick={() => setViewIndex(view.viewIndex - 1)}
            >
              <ChevronLeft className="size-4" />
              Previous
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="font-normal!"
              disabled={view.viewIndex >= view.viewCount - 1}
              onClick={() => setViewIndex(view.viewIndex + 1)}
            >
              Next
              <ChevronRight className="size-4" />
            </Button>
          </div>
        </nav>
      )}
    </section>
  );
}

/** What a picker says while it has no list to show; a page's source is unknown until the list arrives. */
const SOURCE_PICKER_PLACEHOLDER: Partial<Record<SiteHtmlFilesState, string>> = {
  // `idle` is the first render, before the load effect runs.
  idle: "Loading HTML files…",
  loading: "Loading HTML files…",
  failed: "Couldn't load HTML files",
};

function PageSourceSelect({
  page,
  sourceFiles,
  sourceFilesState,
  disabled,
  onUpdate,
}: {
  page: SitePage;
  sourceFiles: ProjectFile[];
  sourceFilesState: SiteHtmlFilesState;
  disabled: boolean;
  onUpdate(fileId: string): void;
}) {
  const selectedFile = sourceFiles.find((file) => file.storagePath === page.htmlStoragePath) ?? null;
  return (
    <div className="flex min-w-0 flex-col items-stretch gap-2 sm:flex-row sm:items-center">
      <div className="w-full sm:w-72">
        <SourceFileCombobox
          value={selectedFile?.id ?? AUTO_PAGE_SOURCE}
          sourceFiles={sourceFiles}
          disabled={disabled || sourceFiles.length === 0}
          placeholder={SOURCE_PICKER_PLACEHOLDER[sourceFilesState]}
          ariaLabel={`Source file for ${page.title}`}
          autoOption={{
            value: AUTO_PAGE_SOURCE,
            label: selectedFile ? "Auto matched" : "Auto matched from generation",
          }}
          onChange={onUpdate}
        />
      </div>
      {selectedFile && <SourceFilePreviewLink file={selectedFile} sourceFiles={sourceFiles} />}
    </div>
  );
}
