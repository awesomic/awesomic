import { Globe, KeyRound, Layers, Link2, Loader2, SlidersHorizontal, Trash2Icon } from "lucide-react";
import { type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { ApiError } from "@/api/client";
import type { Project } from "@/api/projects";
import {
  addSiteDomain,
  createSitePage,
  deleteSiteDomain,
  getSite,
  listProjectSites,
  listSiteDomains,
  listSitePages,
  type ProjectSite,
  publishSite,
  type SiteDomain,
  type SitePage,
  setPrimarySiteDomain,
  updateSitePageSource,
  updateSiteSubdomain,
  verifySiteDomain,
} from "@/api/sites";
import { ArrowPathIcon, CheckIcon, CopyIcon, ExclamationTriangleIcon, LinkIcon, MonitorIcon } from "@/components/icons";
import { KeychainSection } from "@/components/keychain/KeychainSection";
import { ProjectSettingsPanel } from "@/components/project/ProjectSettingsPanel";
import {
  Badge,
  Button,
  ConfirmDialog,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
} from "@/components/ui";
import { Label } from "@/components/ui/label";
import { useSiteHtmlFiles } from "@/hooks/use-site-html-files";
import { openExternalUrl } from "@/lib/desktop-external-links";
import { instanceUiDefaults } from "@/lib/instance-ui-defaults";
import { projectDetailsPatch } from "@/lib/project-details-patch";
import { type SiteSettingsTab, siteSettingsTabFromParam, withSiteSettingsTab } from "@/lib/project-settings-tab";
import { useProjectStore } from "@/stores/project-store";
import { ProjectSiteDomainsSection } from "./ProjectSiteDomainsSection";
import { ProjectSitePagesSection } from "./ProjectSitePagesSection";
import { ProjectStorageSection } from "./ProjectStorageSection";
import { AUTO_PAGE_SOURCE, derivePagePathFromFileName, selectPublishableHtmlFiles } from "./project-site-page-options";
import { copySiteLink, showSitePublishedToast } from "./project-site-publish-toast";
import { resolveSitePublishState, siteStatusBadge } from "./project-sites-publish-state";
import { SitePlatformAccessControl } from "./SitePlatformAccessControl";
import { SiteSearchIndexingControl } from "./SiteSearchIndexingControl";

const EMPTY_SITES: ProjectSite[] = [];
const EMPTY_PAGES: SitePage[] = [];
const EMPTY_DOMAINS: SiteDomain[] = [];

type Visibility = Project["visibility"];
type DefaultAccess = Project["defaultAccess"];

function formatDate(value: string | null): string {
  if (!value) return "Never";
  const time = Date.parse(value);
  if (Number.isNaN(time)) return value;
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    .format(time)
    .replace(",", "");
}

/** `https://app.example/s/` when the server serves the free link on an app-host path, else null. */
function sitePathLinkPrefix(site: ProjectSite): string | null {
  const match = site.previewUrl?.match(/^(https?:\/\/[^/]+\/s\/)[^/]+\/$/);
  return match?.[1] ?? null;
}

function subdomainSuffix(site: ProjectSite): string {
  if (sitePathLinkPrefix(site)) return "/";
  const hostname = site.defaultHostname ?? site.previewUrl?.replace(/^https?:\/\//, "").split("/")[0] ?? "";
  const prefix = `${site.slug}.`;
  if (hostname.toLowerCase().startsWith(prefix)) return `.${hostname.slice(prefix.length)}`;
  // No host yet: the instance's site domain, when it has one.
  return instanceUiDefaults.sitesBaseDomain ? `.${instanceUiDefaults.sitesBaseDomain}` : "";
}

function upsertSite(sites: ProjectSite[], updated: ProjectSite): ProjectSite[] {
  if (sites.some((site) => site.id === updated.id)) {
    return sites.map((site) => (site.id === updated.id ? updated : site));
  }
  return [updated, ...sites];
}

/**
 * Project settings body — rendered inline inside `ProjectCanvasPage`'s Settings
 * tab (right-rail tabs-as-routes), not as a standalone page. Self-contained via
 * `useParams`. Access is field-level: edit controls gate on
 * `project.currentUserCanEdit`, delete on owner role.
 */
export function ProjectSettingsContent({ projectId: propProjectId }: { projectId?: string }) {
  const params = useParams<{ id: string }>();
  const projectId = propProjectId ?? params.id;
  const navigate = useNavigate();
  const projects = useProjectStore((s) => s.projects);
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  const updateProject = useProjectStore((s) => s.updateProject);
  const deleteProject = useProjectStore((s) => s.deleteProject);
  const project = projects.find((p) => p.id === projectId) ?? null;
  const [sites, setSites] = useState<ProjectSite[]>(EMPTY_SITES);
  const [selectedSiteId, setSelectedSiteId] = useState<string | null>(null);
  const [pages, setPages] = useState<SitePage[]>(EMPTY_PAGES);
  const [domains, setDomains] = useState<SiteDomain[]>(EMPTY_DOMAINS);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [subdomainDraft, setSubdomainDraft] = useState("");
  const [savingSubdomain, setSavingSubdomain] = useState(false);
  const [domainDraft, setDomainDraft] = useState("");
  const [addingDomain, setAddingDomain] = useState(false);
  const [domainActionId, setDomainActionId] = useState<string | null>(null);
  const [updatingPageId, setUpdatingPageId] = useState<string | null>(null);
  const [creatingPage, setCreatingPage] = useState(false);
  const [newPageFileId, setNewPageFileId] = useState("");
  const [newPagePath, setNewPagePath] = useState("");
  const [copyingUrl, setCopyingUrl] = useState(false);
  const [name, setName] = useState(project?.name ?? "");
  const [description, setDescription] = useState(project?.description ?? "");
  const [visibility, setVisibility] = useState<Visibility>(project?.visibility ?? "team");
  const [defaultAccess, setDefaultAccess] = useState<DefaultAccess>(project?.defaultAccess ?? "edit");
  const [savingProject, setSavingProject] = useState(false);
  const [deletingProject, setDeletingProject] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  // The URL owns the sub-tab, so every section (not only Keychain) can be linked
  // to and survives a reload. `?tab` is replaced, never pushed, so Back leaves
  // the page rather than stepping through sub-tabs — the project's own tab rule.
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = siteSettingsTabFromParam(searchParams.get("tab"));
  const setTab = useCallback(
    (next: SiteSettingsTab) => {
      setSearchParams((prev) => withSiteSettingsTab(prev, next), { replace: true });
    },
    [setSearchParams],
  );

  useEffect(() => {
    if (!projectId || project) return;
    void fetchProjects();
  }, [fetchProjects, project, projectId]);

  useEffect(() => {
    if (!project) return;
    setName(project.name);
    setDescription(project.description ?? "");
    setVisibility(project.visibility);
    setDefaultAccess(project.defaultAccess);
  }, [project]);

  const refreshSites = useCallback(async () => {
    if (!projectId) return;
    setLoading(true);
    setError(null);
    try {
      const loaded = await listProjectSites(projectId);
      setSites(loaded);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load sites");
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void refreshSites();
  }, [refreshSites]);

  const selectedSite = useMemo(
    () =>
      sites.find((site) => site.id === selectedSiteId) ??
      sites.find((site) => site.status === "published") ??
      sites[0] ??
      null,
    [selectedSiteId, sites],
  );
  const selectedSiteDetailId = selectedSite?.id ?? null;
  const selectedSiteSlug = selectedSite?.slug ?? null;
  const canEditProject = Boolean(project?.currentUserCanEdit);
  const canDeleteProject = project?.currentUserRole === "owner";
  const canManageSharing = project?.currentUserRole === "owner";
  const trimmedProjectName = name.trim();
  const projectPatch = useMemo(
    () =>
      project
        ? projectDetailsPatch(project, {
            name: trimmedProjectName,
            description: description.trim() || null,
            visibility,
            defaultAccess,
          })
        : {},
    [defaultAccess, description, project, trimmedProjectName, visibility],
  );
  const projectDirty = Object.keys(projectPatch).length > 0;

  useEffect(() => {
    if (!selectedSite) {
      if (selectedSiteId) setSelectedSiteId(null);
      return;
    }
    if (selectedSite.id !== selectedSiteId) setSelectedSiteId(selectedSite.id);
  }, [selectedSite, selectedSiteId]);

  useEffect(() => {
    if (!selectedSiteSlug) return;
    setSubdomainDraft(selectedSiteSlug);
    setDomainDraft("");
  }, [selectedSiteSlug]);

  useEffect(() => {
    if (!selectedSiteDetailId) {
      setPages(EMPTY_PAGES);
      setDomains(EMPTY_DOMAINS);
      return;
    }

    let cancelled = false;
    setDetailLoading(true);
    if (!projectId) return;
    Promise.all([
      getSite(projectId, selectedSiteDetailId),
      listSitePages(projectId, selectedSiteDetailId),
      listSiteDomains(projectId, selectedSiteDetailId),
    ])
      .then(([site, loadedPages, loadedDomains]) => {
        if (cancelled) return;
        setSites((current) => upsertSite(current, site));
        setPages(loadedPages);
        setDomains(loadedDomains);
      })
      .catch((err) => {
        if (cancelled) return;
        toast.error(`Couldn't load site details: ${err instanceof Error ? err.message : "unknown"}`);
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [projectId, selectedSiteDetailId]);

  // Only the page picker needs the HTML files, so domains and pages render without waiting for them.
  const htmlFiles = useSiteHtmlFiles(projectId, selectedSiteDetailId, tab === "domains");
  const sourceFiles = useMemo(() => selectPublishableHtmlFiles(htmlFiles.files), [htmlFiles.files]);
  const sourceFilesState = htmlFiles.state;

  useEffect(() => {
    if (!selectedSiteDetailId) return;
    setNewPageFileId("");
    setNewPagePath("");
  }, [selectedSiteDetailId]);

  const handlePublish = useCallback(async () => {
    if (!selectedSite) return;
    setPublishing(true);
    try {
      if (!projectId) return;
      const result = await publishSite(projectId, selectedSite.id);
      setSites((current) => upsertSite(current, result.site));
      showSitePublishedToast(result.publishedUrl);
    } catch (err) {
      toast.error(`Publish failed: ${err instanceof Error ? err.message : "unknown"}`);
    } finally {
      setPublishing(false);
    }
  }, [projectId, selectedSite]);

  const handleProjectSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (!projectId || !canEditProject || !trimmedProjectName || !projectDirty) return;
      setSavingProject(true);
      try {
        await updateProject(projectId, projectPatch);
        toast.success("Project settings updated.");
      } catch (err) {
        toast.error(`Couldn't update project: ${err instanceof Error ? err.message : "unknown error"}`);
      } finally {
        setSavingProject(false);
      }
    },
    [canEditProject, projectDirty, projectId, projectPatch, trimmedProjectName, updateProject],
  );

  const handleDeleteProject = useCallback(async () => {
    if (!projectId || !canDeleteProject) return;
    setDeletingProject(true);
    try {
      await deleteProject(projectId);
      toast.success("Project deleted.");
      navigate("/projects");
    } catch (err) {
      toast.error(`Couldn't delete project: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      setDeletingProject(false);
    }
  }, [canDeleteProject, deleteProject, navigate, projectId]);

  const handleCopyUrl = useCallback(async () => {
    const url = selectedSite?.publishedUrl ?? selectedSite?.previewUrl;
    if (!url) return;
    setCopyingUrl(true);
    try {
      await copySiteLink(url);
    } finally {
      setCopyingUrl(false);
    }
  }, [selectedSite?.previewUrl, selectedSite?.publishedUrl]);

  const handleSaveSubdomain = useCallback(async () => {
    if (!projectId || !selectedSite) return;
    setSavingSubdomain(true);
    try {
      const result = await updateSiteSubdomain(projectId, selectedSite.id, subdomainDraft);
      setSites((current) => upsertSite(current, result.site));
      setDomains(result.domains);
      toast.success("Free Awesomic subdomain updated");
    } catch (err) {
      toast.error(`Subdomain update failed: ${err instanceof Error ? err.message : "unknown"}`);
    } finally {
      setSavingSubdomain(false);
    }
  }, [projectId, selectedSite, subdomainDraft]);

  const handleAddDomain = useCallback(async () => {
    if (!projectId || !selectedSite) return;
    setAddingDomain(true);
    try {
      const domain = await addSiteDomain(projectId, selectedSite.id, domainDraft);
      setDomains((current) => [domain, ...current]);
      setSites((current) =>
        current.map((site) => (site.id === selectedSite.id ? { ...site, domainCount: site.domainCount + 1 } : site)),
      );
      setDomainDraft("");
      toast.success("Domain added. Add the two DNS records shown below, then choose Verify.");
    } catch (err) {
      toast.error(`Could not add domain: ${err instanceof Error ? err.message : "unknown"}`);
    } finally {
      setAddingDomain(false);
    }
  }, [domainDraft, projectId, selectedSite]);

  const handleVerifyDomain = useCallback(
    async (domainId: string): Promise<string | null> => {
      if (!projectId || !selectedSite) return null;
      setDomainActionId(domainId);
      try {
        const domain = await verifySiteDomain(projectId, selectedSite.id, domainId);
        setDomains((current) => current.map((item) => (item.id === domain.id ? domain : item)));
        toast.success("Domain connected");
        return null;
      } catch (err) {
        toast.error("Domain isn't connected yet. The next step is on the domain card.");
        // A 4xx message is the user's next step and stays on the domain card; a
        // 5xx is Studio or Cloudflare failing, whose raw text means nothing to them.
        return err instanceof ApiError && err.status < 500
          ? err.message
          : "Studio could not check this domain right now. Try Verify again in a minute.";
      } finally {
        setDomainActionId(null);
      }
    },
    [projectId, selectedSite],
  );

  const handleSetPrimaryDomain = useCallback(
    async (domainId: string) => {
      if (!projectId || !selectedSite) return;
      setDomainActionId(domainId);
      try {
        const nextDomains = await setPrimarySiteDomain(projectId, selectedSite.id, domainId);
        setDomains(nextDomains);
        const primary = nextDomains.find((domain) => domain.isPrimary) ?? null;
        setSites((current) =>
          current.map((site) =>
            site.id === selectedSite.id
              ? {
                  ...site,
                  primaryDomain: primary?.hostname ?? site.primaryDomain,
                  publishedUrl:
                    primary && site.publishedUrl
                      ? primary.hostname === site.defaultHostname
                        ? (site.previewUrl ?? site.publishedUrl)
                        : `https://${primary.hostname}`
                      : site.publishedUrl,
                }
              : site,
          ),
        );
        toast.success("Primary domain updated");
      } catch (err) {
        toast.error(`Could not update primary domain: ${err instanceof Error ? err.message : "unknown"}`);
      } finally {
        setDomainActionId(null);
      }
    },
    [projectId, selectedSite],
  );

  const handleDeleteDomain = useCallback(
    async (domainId: string) => {
      if (!projectId || !selectedSite) return;
      setDomainActionId(domainId);
      try {
        const nextDomains = await deleteSiteDomain(projectId, selectedSite.id, domainId);
        setDomains(nextDomains);
        setSites((current) =>
          current.map((site) => (site.id === selectedSite.id ? { ...site, domainCount: nextDomains.length } : site)),
        );
        toast.success("Domain removed");
      } catch (err) {
        toast.error(`Could not remove domain: ${err instanceof Error ? err.message : "unknown"}`);
      } finally {
        setDomainActionId(null);
      }
    },
    [projectId, selectedSite],
  );

  const handleNewPageFileChange = useCallback(
    (fileId: string) => {
      setNewPageFileId(fileId);
      const file = sourceFiles.find((item) => item.id === fileId) ?? null;
      if (!file) return;
      setNewPagePath((current) => current.trim() || derivePagePathFromFileName(file.name));
    },
    [sourceFiles],
  );

  const handleCreatePage = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (!projectId || !selectedSite || !newPageFileId) return;
      const existingPath = newPagePath.trim();
      setCreatingPage(true);
      try {
        const page = await createSitePage(projectId, selectedSite.id, {
          fileId: newPageFileId,
          path: existingPath || null,
        });
        const hadPage = pages.some((item) => item.id === page.id || item.path === page.path);
        setPages((current) => {
          if (current.some((item) => item.id === page.id)) {
            return current.map((item) => (item.id === page.id ? page : item));
          }
          if (current.some((item) => item.path === page.path)) {
            return current.map((item) => (item.path === page.path ? page : item));
          }
          return [...current, page];
        });
        if (!hadPage) {
          setSites((current) =>
            current.map((site) =>
              site.id === selectedSite.id
                ? { ...site, pageCount: site.pageCount + 1, updatedAt: page.updatedAt }
                : site,
            ),
          );
        }
        setNewPageFileId("");
        setNewPagePath("");
        toast.success("Page added");
      } catch (err) {
        toast.error(`Could not add page: ${err instanceof Error ? err.message : "unknown"}`);
      } finally {
        setCreatingPage(false);
      }
    },
    [newPageFileId, newPagePath, pages, projectId, selectedSite],
  );

  const handleUpdatePageSource = useCallback(
    async (pageId: string, fileId: string) => {
      if (!projectId || !selectedSite || fileId === AUTO_PAGE_SOURCE) return;
      setUpdatingPageId(pageId);
      try {
        const page = await updateSitePageSource(projectId, selectedSite.id, pageId, fileId);
        setPages((current) => current.map((item) => (item.id === page.id ? page : item)));
        toast.success("Page source updated");
      } catch (err) {
        toast.error(`Could not update page source: ${err instanceof Error ? err.message : "unknown"}`);
      } finally {
        setUpdatingPageId(null);
      }
    },
    [projectId, selectedSite],
  );

  const latestPages = pages;
  const latestDomains = domains;
  const primaryUrl = selectedSite?.publishedUrl ?? selectedSite?.previewUrl ?? null;

  const siteSelector =
    sites.length > 1 && selectedSite ? (
      <label className="block max-w-xs space-y-1.5">
        <span className="text-xs text-muted-foreground">Website</span>
        <Select value={selectedSite.id} onValueChange={setSelectedSiteId}>
          <SelectTrigger className="w-full">
            <SelectValue />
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
    ) : null;

  const renderSiteGate = (children: (site: ProjectSite) => ReactNode): ReactNode => {
    if (loading) return <Skeleton className="h-40 w-full rounded-lg" />;
    if (error)
      return (
        <div className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4">
          <ExclamationTriangleIcon className="mt-0.5 size-5 shrink-0 text-destructive" />
          <div>
            <p className="text-sm font-medium text-foreground">Could not load websites</p>
            <p className="mt-1 text-xs text-muted-foreground">{error}</p>
            <Button className="mt-3 font-normal!" variant="outline" size="sm" onClick={() => void refreshSites()}>
              Retry
            </Button>
          </div>
        </div>
      );
    if (sites.length === 0) return <NoWebsiteCard />;
    if (!selectedSite) return null;
    return children(selectedSite);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <div className="shrink-0">
        <div className="mx-auto max-w-3xl px-6 pb-3 pt-0.5">
          <ToggleGroup
            type="single"
            value={tab}
            onValueChange={(value) => value && setTab(value as SiteSettingsTab)}
            variant="outline"
            spacing={0}
            aria-label="Settings sections"
          >
            <ToggleGroupItem value="general" className="gap-2">
              <SlidersHorizontal className="size-3.5" />
              General
            </ToggleGroupItem>
            <ToggleGroupItem value="publishing" className="gap-2 border-l-0!">
              <Globe className="size-3.5" />
              Publishing
            </ToggleGroupItem>
            <ToggleGroupItem value="domains" className="gap-2 border-l-0!">
              <Layers className="size-3.5" />
              Domains &amp; Pages
            </ToggleGroupItem>
            <ToggleGroupItem value="keychain" className="gap-2 border-l-0!">
              <KeyRound className="size-3.5" />
              Keychain
            </ToggleGroupItem>
            <ToggleGroupItem value="connected" className="gap-2 border-l-0!">
              <Link2 className="size-3.5" />
              Connected
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl p-6">
          {tab === "general" && (
            <div className="space-y-10">
              <ProjectDetailsSection
                project={project}
                name={name}
                description={description}
                visibility={visibility}
                defaultAccess={defaultAccess}
                saving={savingProject}
                dirty={projectDirty}
                canEdit={canEditProject}
                canManageSharing={canManageSharing}
                onNameChange={setName}
                onDescriptionChange={setDescription}
                onVisibilityChange={setVisibility}
                onDefaultAccessChange={setDefaultAccess}
                onSubmit={handleProjectSubmit}
              />
              <ProjectStorageSection projectId={projectId} />
              <DangerZoneSection
                project={project}
                deleting={deletingProject}
                canDelete={canDeleteProject}
                onRequestDelete={() => setConfirmDeleteOpen(true)}
              />
            </div>
          )}

          {tab === "publishing" && (
            <div className="space-y-10">
              {siteSelector}
              {projectId
                ? renderSiteGate((site) => (
                    <>
                      <LiveLinkSection
                        site={site}
                        pages={latestPages}
                        primaryUrl={primaryUrl}
                        publishing={publishing}
                        copyingUrl={copyingUrl}
                        onCopy={() => void handleCopyUrl()}
                        onPublish={() => void handlePublish()}
                      />
                      <StudioLinkSettings
                        site={site}
                        projectId={projectId}
                        canEdit={canEditProject}
                        subdomainDraft={subdomainDraft}
                        savingSubdomain={savingSubdomain}
                        onSubdomainDraftChange={setSubdomainDraft}
                        onSaveSubdomain={() => void handleSaveSubdomain()}
                        onSiteUpdated={(updated) => setSites((current) => upsertSite(current, updated))}
                      />
                    </>
                  ))
                : null}
            </div>
          )}

          {tab === "keychain" && (
            <KeychainSection projectId={projectId} canEditProject={project ? canEditProject : undefined} />
          )}
          {tab === "connected" && <ProjectSettingsPanel project={project} disabled={!canEditProject} />}
          {tab === "domains" && (
            <div className="space-y-10">
              {siteSelector}
              {renderSiteGate(() =>
                detailLoading ? (
                  <Skeleton className="h-40 w-full rounded-lg" />
                ) : (
                  <>
                    <ProjectSiteDomainsSection
                      domains={latestDomains}
                      domainDraft={domainDraft}
                      addingDomain={addingDomain}
                      actionDomainId={domainActionId}
                      onDomainDraftChange={setDomainDraft}
                      onAddDomain={() => void handleAddDomain()}
                      onVerify={handleVerifyDomain}
                      onSetPrimary={(domainId) => void handleSetPrimaryDomain(domainId)}
                      onDelete={(domainId) => void handleDeleteDomain(domainId)}
                    />
                    <ProjectSitePagesSection
                      // Search and view position belong to one site; a new site starts fresh.
                      key={selectedSiteDetailId ?? undefined}
                      pages={latestPages}
                      sourceFiles={sourceFiles}
                      sourceFilesState={sourceFilesState}
                      updatingPageId={updatingPageId}
                      creatingPage={creatingPage}
                      newPageFileId={newPageFileId}
                      newPagePath={newPagePath}
                      onNewPageFileChange={handleNewPageFileChange}
                      onNewPagePathChange={setNewPagePath}
                      onCreatePage={(event) => void handleCreatePage(event)}
                      onUpdatePageSource={(pageId, fileId) => void handleUpdatePageSource(pageId, fileId)}
                    />
                  </>
                ),
              )}
            </div>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title={`Delete "${project?.name ?? "this project"}"?`}
        description="This permanently deletes the project and its related chats, files, generated artifacts, and sites. This cannot be undone."
        confirmLabel="Delete project"
        destructive
        onConfirm={() => void handleDeleteProject()}
      />
    </div>
  );
}

interface ProjectDetailsSectionProps {
  project: Project | null;
  name: string;
  description: string;
  visibility: Visibility;
  defaultAccess: DefaultAccess;
  saving: boolean;
  dirty: boolean;
  canEdit: boolean;
  canManageSharing: boolean;
  onNameChange(value: string): void;
  onDescriptionChange(value: string): void;
  onVisibilityChange(value: Visibility): void;
  onDefaultAccessChange(value: DefaultAccess): void;
  onSubmit(event: FormEvent<HTMLFormElement>): void;
}

function ProjectDetailsSection({
  project,
  name,
  description,
  visibility,
  defaultAccess,
  saving,
  dirty,
  canEdit,
  canManageSharing,
  onNameChange,
  onDescriptionChange,
  onVisibilityChange,
  onDefaultAccessChange,
  onSubmit,
}: ProjectDetailsSectionProps) {
  const trimmedName = name.trim();

  return (
    <form className="space-y-5" onSubmit={onSubmit}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="text-sm font-medium text-foreground">Project details</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Update the project name, description, visibility, and default team access.
          </p>
        </div>
        <Button
          type="submit"
          size="sm"
          className="font-normal!"
          disabled={!canEdit || saving || !trimmedName || !dirty}
        >
          {saving && <Loader2 className="size-4 animate-spin" />}
          Save changes
        </Button>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <div className="space-y-2">
          <Label htmlFor="project-settings-name">Name</Label>
          <Input
            id="project-settings-name"
            value={name}
            disabled={!canEdit || saving}
            aria-invalid={!trimmedName}
            onChange={(event) => onNameChange(event.target.value)}
            placeholder="Project name"
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="project-settings-visibility">Visibility</Label>
          <Select
            value={visibility}
            disabled={!canManageSharing || saving}
            onValueChange={(value) => onVisibilityChange(value as Visibility)}
          >
            <SelectTrigger id="project-settings-visibility" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="team">Team</SelectItem>
              <SelectItem value="private">Private</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-2">
          <Label htmlFor="project-settings-access">Default access</Label>
          <Select
            value={defaultAccess}
            disabled={!canManageSharing || saving || visibility === "private"}
            onValueChange={(value) => onDefaultAccessChange(value as DefaultAccess)}
          >
            <SelectTrigger id="project-settings-access" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="edit">Can edit</SelectItem>
              <SelectItem value="view">Can view</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor="project-settings-description">Description</Label>
        <Textarea
          id="project-settings-description"
          value={description}
          disabled={!canEdit || saving}
          onChange={(event) => onDescriptionChange(event.target.value)}
          placeholder="Optional project description"
        />
      </div>

      {!canEdit ? (
        <p className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground">
          You have view access to this project. Ask an owner or editor to change settings.
        </p>
      ) : (
        !canManageSharing && (
          <p className="text-xs text-muted-foreground">
            Only the project owner can change visibility and default access.
          </p>
        )
      )}

      {!project && <p className="text-sm text-muted-foreground">Loading project settings…</p>}
    </form>
  );
}

interface DangerZoneSectionProps {
  project: Project | null;
  deleting: boolean;
  canDelete: boolean;
  onRequestDelete(): void;
}

function DangerZoneSection({ project, deleting, canDelete, onRequestDelete }: DangerZoneSectionProps) {
  return (
    <section className="rounded-lg border border-destructive/30 bg-destructive/5 p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-foreground">Delete project</h2>
          <p className="mt-1 max-w-2xl text-xs text-muted-foreground">
            Permanently removes this project and its chats, files, generated artifacts, and published sites. This cannot
            be undone.
          </p>
          {!canDelete && (
            <p className="mt-2 text-xs text-muted-foreground">Only the project owner can delete this project.</p>
          )}
        </div>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          className="shrink-0 font-normal!"
          disabled={!canDelete || !project || deleting}
          onClick={onRequestDelete}
        >
          Delete
          {deleting ? <Loader2 className="size-3 animate-spin" /> : <Trash2Icon className="size-3" />}
        </Button>
      </div>
    </section>
  );
}

interface StudioLinkSettingsProps {
  site: ProjectSite;
  projectId: string;
  canEdit: boolean;
  subdomainDraft: string;
  savingSubdomain: boolean;
  onSubdomainDraftChange(value: string): void;
  onSaveSubdomain(): void;
  onSiteUpdated(site: ProjectSite): void;
}

function StudioLinkSettings({
  site,
  projectId,
  canEdit,
  subdomainDraft,
  savingSubdomain,
  onSubdomainDraftChange,
  onSaveSubdomain,
  onSiteUpdated,
}: StudioLinkSettingsProps) {
  const subdomainChanged = subdomainDraft.trim().toLowerCase() !== site.slug;
  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-sm font-medium text-foreground">Awesomic link settings</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          The studio link is created automatically. Rename it only when the default URL is not the one you want to
          share.
        </p>
      </div>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Metric label="Pages" value={String(site.pageCount)} />
        <Metric label="Domains" value={String(site.domainCount)} />
        <Metric label="Last publish" value={formatDate(site.lastPublishedAt)} />
        <Metric label="Updated" value={formatDate(site.updatedAt)} />
      </dl>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {sitePathLinkPrefix(site) && (
            <span className="shrink-0 font-mono text-xs text-muted-foreground">{sitePathLinkPrefix(site)}</span>
          )}
          <Input
            value={subdomainDraft}
            onChange={(event) => onSubdomainDraftChange(event.target.value)}
            placeholder="launch-site"
            aria-label="Awesomic link subdomain"
            className="font-mono"
          />
          <span className="shrink-0 font-mono text-xs text-muted-foreground">{subdomainSuffix(site)}</span>
        </div>
        <Button
          size="sm"
          className="font-normal!"
          onClick={onSaveSubdomain}
          disabled={!subdomainChanged || savingSubdomain}
        >
          {savingSubdomain ? "Saving" : "Save"}
        </Button>
      </div>
      <SitePlatformAccessControl
        key={site.id}
        projectId={projectId}
        siteId={site.id}
        platformAccess={site.platformAccess}
        canEdit={canEdit}
        onUpdated={onSiteUpdated}
      />
      <SiteSearchIndexingControl
        key={`${site.id}-search`}
        projectId={projectId}
        siteId={site.id}
        searchIndexing={site.searchIndexing}
        platformAccess={site.platformAccess}
        canEdit={canEdit}
        onUpdated={onSiteUpdated}
      />
    </section>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-border bg-card px-3 py-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 truncate text-sm font-medium text-foreground">{value}</dd>
    </div>
  );
}

interface LiveLinkSectionProps {
  site: ProjectSite;
  pages: SitePage[];
  primaryUrl: string | null;
  publishing: boolean;
  copyingUrl: boolean;
  onCopy(): void;
  onPublish(): void;
}

function LiveLinkSection({ site, pages, primaryUrl, publishing, copyingUrl, onCopy, onPublish }: LiveLinkSectionProps) {
  const publishState = resolveSitePublishState(site, pages);
  const statusBadge = siteStatusBadge(site.status, site.lastPublishFailure !== null);

  return (
    <section className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-medium text-foreground">Live link</h2>
            <Badge variant={statusBadge.variant}>{statusBadge.label}</Badge>
          </div>
          <p className="mt-1 max-w-xl text-xs text-muted-foreground">{publishState.message}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {primaryUrl && (
            <>
              <Button size="sm" variant="outline" className="font-normal!" onClick={onCopy} disabled={copyingUrl}>
                <CopyIcon className="size-4" />
                {copyingUrl ? "Copying" : "Copy link"}
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="font-normal!"
                onClick={() =>
                  openExternalUrl(primaryUrl, window, () => toast.error("Couldn't open site in your browser"))
                }
              >
                <LinkIcon className="size-4" />
                Open
              </Button>
            </>
          )}
          {publishState.showPublishButton && (
            <Button
              size="sm"
              className="font-normal!"
              onClick={onPublish}
              disabled={publishing || !site.currentUserCanPublish}
            >
              {publishing ? <ArrowPathIcon className="size-4 animate-spin" /> : <CheckIcon className="size-4" />}
              {publishing ? "Publishing" : "Publish"}
            </Button>
          )}
        </div>
      </div>

      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Input
            readOnly
            value={primaryUrl ?? "No Awesomic link assigned"}
            aria-label="Awesomic link"
            className="font-mono"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Copy studio link"
            onClick={onCopy}
            disabled={!primaryUrl || copyingUrl}
            className="shrink-0"
          >
            <CopyIcon className="size-4" />
          </Button>
        </div>
        <p className="shrink-0 text-xs text-muted-foreground">
          {site.lastPublishedAt
            ? `Updated ${formatDate(site.lastPublishedAt)}`
            : `Prepared ${formatDate(site.updatedAt)}`}
        </p>
      </div>
    </section>
  );
}

function NoWebsiteCard() {
  return (
    <div className="flex min-h-60 flex-col items-center justify-center rounded-lg border border-dashed border-border bg-muted/40 p-8 text-center">
      <div className="mb-3 flex size-10 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        <MonitorIcon className="size-5" />
      </div>
      <h2 className="text-sm font-medium text-foreground">No website yet</h2>
      <p className="mt-1 max-w-xs text-xs leading-relaxed text-muted-foreground">
        Generated website artifacts will appear here after a site run completes.
      </p>
    </div>
  );
}
