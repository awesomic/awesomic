import type { LucideIcon } from "lucide-react";
import {
  BookOpen,
  ChevronLeft,
  CirclePlay,
  ExternalLink,
  FileText,
  Folder,
  Heart,
  Pencil,
  Plus,
  ShieldCheck,
  UserCheck,
  Users,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import type { Skill, SkillSourceKind, UserSkillVisibility } from "@/api/skills";
import { getSkill, getSkillFiles, likeSkill, unlikeSkill, updateSkill } from "@/api/skills";
import { SkillConnectDialog } from "@/components/connect/ConnectDialog";
import { GithubIcon } from "@/components/icons";
import {
  Badge,
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { useSkill } from "@/hooks/useSkills";
import { renderMarkdown } from "@/lib/markdown";
import {
  extractFrontmatter,
  groupSkillFilesToTree,
  htmlToMarkdown,
  type SkillFileTreeNode,
  stripFrontmatter,
} from "@/lib/skill-detail-view";
import { useAuthStore } from "@/stores/auth-store";
import { useComposerAttachmentStore } from "@/stores/composer-attachment-store";
import { SkillCoverEditor } from "./skill-cover-field";
import { SkillCoverStage, skillCoverPreview } from "./skill-cover-media";

const SOURCE_LABEL: Record<SkillSourceKind, string> = {
  system: "Awesomic",
  team: "Team",
  manual: "Team",
  github: "GitHub",
};

function SourceIcon({ kind, className }: { kind: SkillSourceKind; className?: string | undefined }) {
  if (kind === "team" || kind === "manual") return <Users className={className} aria-hidden />;
  if (kind === "github") return <GithubIcon className={className} />;
  return <BookOpen className={className} aria-hidden />;
}

type ContentView = "rendered" | "raw";

type EditForm = {
  name: string;
  category: string;
  description: string;
  longDescription: string;
  visibility: UserSkillVisibility | "public";
  tags: string;
};

/** A skill already public stays public; users can no longer make a skill public. */
function editableVisibility(value: Skill["visibility"]): EditForm["visibility"] {
  return value === "team" || value === "public" ? value : "private";
}

function defaultActiveFile(skill: Skill): string {
  return skill.files.find((file) => file.path === "SKILL.md")?.path ?? skill.files[0]?.path ?? "";
}

function draftFilesFromSkill(skill: Skill): Record<string, string> {
  return Object.fromEntries(skill.files.map((file) => [file.path, file.content]));
}

function editFormFromSkill(skill: Skill): EditForm {
  return {
    name: skill.name,
    category: skill.category,
    description: skill.description,
    longDescription: skill.longDescription,
    visibility: editableVisibility(skill.visibility),
    tags: skill.tags.join(", "),
  };
}

export function SkillDetailView({
  slug,
  projectId,
  taskId,
  backFrom,
  onBack,
  dense = false,
  embed = false,
}: {
  slug: string | undefined;
  projectId: string | null;
  taskId: string | null;
  taskName: string | null;
  backFrom: string | null;
  onBack?: (() => void) | undefined;
  dense?: boolean;
  embed?: boolean;
}) {
  const primary = useSkill(slug, { taskId, projectId });
  const recoveryKey = `${slug ?? ""}:${projectId ?? ""}:${taskId ?? ""}`;
  const [recovery, setRecovery] = useState<{
    key: string;
    status: "loading" | "ready" | "not-found" | "error";
    skill: Skill | null;
  } | null>(null);

  useEffect(() => {
    if (!slug || !primary.error) {
      setRecovery(null);
      return;
    }
    let cancelled = false;
    setRecovery({ key: recoveryKey, status: "loading", skill: null });
    void getSkill(slug, { taskId, projectId }).then(
      (skill) => {
        if (cancelled) return;
        setRecovery({
          key: recoveryKey,
          status: skill ? "ready" : "not-found",
          skill,
        });
      },
      () => {
        if (!cancelled) setRecovery({ key: recoveryKey, status: "error", skill: null });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [primary.error, projectId, recoveryKey, slug, taskId]);

  const activeRecovery = recovery?.key === recoveryKey ? recovery : null;
  const skill = primary.skill ?? activeRecovery?.skill ?? null;
  const filesUnavailable = Boolean(!primary.skill && activeRecovery?.status === "ready");
  const loading =
    primary.loading || (Boolean(primary.error) && (!activeRecovery || activeRecovery.status === "loading"));
  const notFound = primary.notFound || activeRecovery?.status === "not-found";
  const error = primary.error && activeRecovery?.status === "error" ? primary.error : null;

  return (
    <>
      {loading && (
        <div className="rounded-lg border border-dashed border-border bg-muted px-6 py-12 text-center">
          <p className="text-sm text-muted-foreground">Loading skill…</p>
        </div>
      )}

      {!loading && notFound && (
        <div className="rounded-lg border border-dashed border-border bg-muted px-6 py-12 text-center">
          <p className="font-heading text-sm font-semibold text-foreground">Skill not found</p>
          <p className="mt-1 text-sm text-muted-foreground">It may have been removed or the link is wrong.</p>
        </div>
      )}

      {!loading && !skill && !notFound && error && (
        <div className="rounded-lg border border-dashed border-border bg-muted px-6 py-12 text-center">
          <p className="font-heading text-sm font-semibold text-foreground">Could not load this skill</p>
          <p className="mt-1 text-sm text-muted-foreground">Something went wrong. Try again in a moment.</p>
        </div>
      )}

      {!loading && skill && (
        <div className={cn(dense || embed ? "@container w-full" : "w-full max-w-7xl")}>
          <SkillDetail
            skill={skill}
            projectId={projectId}
            taskId={taskId}
            backFrom={backFrom}
            onBack={onBack}
            dense={dense || embed}
            filesUnavailable={filesUnavailable}
          />
        </div>
      )}
    </>
  );
}

function SkillDetail({
  skill,
  projectId,
  taskId,
  backFrom,
  onBack,
  dense,
  filesUnavailable,
}: {
  skill: Skill;
  projectId: string | null;
  taskId: string | null;
  backFrom: string | null;
  onBack?: (() => void) | undefined;
  dense: boolean;
  filesUnavailable: boolean;
}) {
  const navigate = useNavigate();
  const skillsBackQs = new URLSearchParams();
  if (projectId) skillsBackQs.set("project", projectId);
  if (taskId) skillsBackQs.set("task", taskId);
  const skillsBackHref = `/skills${skillsBackQs.toString() ? `?${skillsBackQs.toString()}` : ""}`;
  const currentUserId = useAuthStore((s) => s.user?.id ?? null);
  const [currentSkill, setCurrentSkill] = useState(skill);
  const [contentView, setContentView] = useState<ContentView>("rendered");
  const [activeFile, setActiveFile] = useState<string>(defaultActiveFile(skill));
  const [likeBusy, setLikeBusy] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [editForm, setEditForm] = useState<EditForm>(() => editFormFromSkill(skill));
  const [draftFiles, setDraftFiles] = useState<Record<string, string>>(() => draftFilesFromSkill(skill));
  const [fileResetNonce, setFileResetNonce] = useState(0);
  const [fileSaveError, setFileSaveError] = useState(false);
  const contentPaneRef = useRef<HTMLDivElement | null>(null);
  const canEdit =
    !filesUnavailable &&
    currentSkill.sourceKind === "manual" &&
    !!currentUserId &&
    currentSkill.createdBy === currentUserId;
  const file = currentSkill.files.find((f) => f.path === activeFile) ?? currentSkill.files[0];
  const activePath = file?.path ?? "SKILL.md";
  const fileTree = useMemo(() => groupSkillFilesToTree(currentSkill.files), [currentSkill.files]);
  const descriptionHtml = useMemo(
    () => (currentSkill.longDescription ? renderMarkdown(currentSkill.longDescription) : ""),
    [currentSkill.longDescription],
  );
  const fileHtml = useMemo(() => renderMarkdown(stripFrontmatter(file?.content ?? "")), [file?.content]);
  const filesDirty = useMemo(() => {
    const base = draftFilesFromSkill(currentSkill);
    const keys = new Set([...Object.keys(base), ...Object.keys(draftFiles)]);
    for (const key of keys) {
      if ((draftFiles[key] ?? "") !== (base[key] ?? "")) return true;
    }
    return false;
  }, [draftFiles, currentSkill]);
  const metaDirty = useMemo(
    () => JSON.stringify(editFormFromSkill(currentSkill)) !== JSON.stringify(editForm),
    [editForm, currentSkill],
  );

  useEffect(() => {
    setCurrentSkill(skill);
    setActiveFile(defaultActiveFile(skill));
    setEditForm(editFormFromSkill(skill));
    setDraftFiles(draftFilesFromSkill(skill));
    setEditOpen(false);
    setFileSaveError(false);
    setFileResetNonce((n) => n + 1);
    setContentView("rendered");
  }, [skill]);

  function goBack() {
    if (onBack) onBack();
    else navigate(skillsBackHref, backFrom ? { state: { from: backFrom } } : undefined);
  }

  function selectFile(path: string) {
    setActiveFile(path);
    const pane = contentPaneRef.current;
    const tree = pane?.previousElementSibling;
    if (!pane || !tree) return;
    const stacked = Math.abs(pane.getBoundingClientRect().left - tree.getBoundingClientRect().left) < 5;
    if (stacked) pane.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function startEditing() {
    setEditForm(editFormFromSkill(currentSkill));
    setEditOpen(true);
  }

  function cancelEditing() {
    setEditForm(editFormFromSkill(currentSkill));
    setDraftFiles(draftFilesFromSkill(currentSkill));
    setEditOpen(false);
  }

  function toggleTopEdit() {
    if (editBusy) return;
    if (!editOpen) {
      startEditing();
      return;
    }
    if (metaDirty || filesDirty) void handleSaveEdit();
    else cancelEditing();
  }

  const persistFiles = useCallback(async () => {
    const files = Object.entries(draftFiles).map(([path, content]) => ({ path, content }));
    const skillMd = draftFiles["SKILL.md"] ?? files[0]?.content ?? "";
    try {
      const result = await updateSkill(currentSkill.slug, {
        name: currentSkill.name,
        description: currentSkill.description,
        longDescription: currentSkill.longDescription,
        content: skillMd,
        files,
        visibility: editableVisibility(currentSkill.visibility),
        category: currentSkill.category,
        tags: currentSkill.tags,
      });
      const savedFiles = files.map(({ path, content }) => ({
        path,
        content,
        size: new TextEncoder().encode(content).length,
      }));
      setCurrentSkill({ ...result.skill, files: savedFiles });
      setFileSaveError(false);
    } catch (err) {
      setFileSaveError(true);
      toast.error(`Could not save changes: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  }, [draftFiles, currentSkill]);

  useEffect(() => {
    if (!canEdit || !filesDirty) return;
    const timer = setTimeout(() => {
      void persistFiles();
    }, 900);
    return () => clearTimeout(timer);
  }, [canEdit, filesDirty, persistFiles]);

  function handleRenderedInput(event: FormEvent<HTMLDivElement>) {
    const markdown = htmlToMarkdown(event.currentTarget);
    const frontmatter = extractFrontmatter(draftFiles[activePath] ?? "");
    setDraftFiles((current) => ({ ...current, [activePath]: frontmatter + markdown }));
  }

  async function handleLike() {
    setLikeBusy(true);
    try {
      const result = currentSkill.likedByMe ? await unlikeSkill(currentSkill.slug) : await likeSkill(currentSkill.slug);
      setCurrentSkill((existing) => ({ ...result.skill, files: existing.files }));
    } catch (err) {
      toast.error(`Could not update like: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      setLikeBusy(false);
    }
  }

  function useInMessage() {
    const skillMd = currentSkill.files.find((candidate) => candidate.path === "SKILL.md")?.content ?? "";
    const result = useComposerAttachmentStore.getState().queue({
      kind: currentSkill.kind,
      ref: currentSkill.id,
      title: currentSkill.name,
      preview: skillCoverPreview(currentSkill),
      meta: {
        description: currentSkill.description,
        text: currentSkill.kind === "prompt" ? skillMd : null,
        href:
          currentSkill.kind === "prompt"
            ? `/explore/prompts/${currentSkill.id}`
            : `/explore/skills/${currentSkill.slug}`,
        versionId: currentSkill.latestVersionId,
        connected: currentSkill.kind === "prompt" || currentSkill.installed,
      },
    });
    toast(result === "duplicate" ? "Already in your message" : `Added ${currentSkill.name} to your message`);
  }

  async function handleSaveEdit() {
    const files = Object.entries(draftFiles).map(([path, content]) => ({ path, content }));
    const skillMd = draftFiles["SKILL.md"] ?? files[0]?.content ?? "";
    setEditBusy(true);
    try {
      const result = await updateSkill(currentSkill.slug, {
        name: editForm.name,
        description: editForm.description,
        longDescription: editForm.longDescription,
        content: skillMd,
        files,
        visibility: editForm.visibility,
        category: editForm.category,
        tags: editForm.tags
          .split(",")
          .map((tag) => tag.trim())
          .filter(Boolean),
      });
      const nextFiles = await getSkillFiles(result.skill.slug);
      const updated = { ...result.skill, files: nextFiles.files };
      setCurrentSkill(updated);
      setEditForm(editFormFromSkill(updated));
      setDraftFiles(draftFilesFromSkill(updated));
      setFileResetNonce((n) => n + 1);
      setActiveFile(defaultActiveFile(updated));
      setEditOpen(false);
      toast.success(`${result.skill.name} updated`);
    } catch (err) {
      toast.error(`Could not update skill: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      setEditBusy(false);
    }
  }

  return (
    <>
      <header className="mb-[11px] flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          {!dense && (
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                onClick={goBack}
                aria-label="Back to skills"
                className="-ml-1 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronLeft className="size-4" />
              </button>
              <h2 className="truncate font-heading text-base font-semibold leading-7 text-foreground">
                {currentSkill.name}
              </h2>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline">{currentSkill.category}</Badge>
            <Badge variant="secondary">
              <SourceIcon kind={currentSkill.sourceKind} className="size-2.5" />
              {SOURCE_LABEL[currentSkill.sourceKind]}
            </Badge>
            <Badge variant="outline">{currentSkill.scopeLabel}</Badge>
            {currentSkill.verified && (
              <Badge variant="success">
                <ShieldCheck className="size-2.5" />
                Verified
              </Badge>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={useInMessage}>
            Use in message
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5 font-normal!"
            disabled={likeBusy}
            aria-label={`Like ${currentSkill.name}`}
            aria-pressed={currentSkill.likedByMe}
            onClick={() => void handleLike()}
          >
            <Heart className={cn("size-3.5", currentSkill.likedByMe && "fill-current")} />
            {currentSkill.likedByMe ? "Liked" : "Like"}
          </Button>
          {canEdit && (
            <Button
              type="button"
              variant={editOpen ? "default" : "outline"}
              size="sm"
              className="gap-1.5 font-normal!"
              disabled={editBusy}
              onClick={toggleTopEdit}
              aria-expanded={editOpen}
            >
              <Pencil className="size-3.5" />
              {editOpen ? "Editing" : "Edit"}
            </Button>
          )}
          {currentSkill.sourceUrl && (
            <Button asChild variant="outline" size="sm" className="gap-1.5 font-normal!">
              <a href={currentSkill.sourceUrl} target="_blank" rel="noreferrer noopener">
                <ExternalLink className="size-3.5" />
                Open source
              </a>
            </Button>
          )}
          <SkillConnectDialog
            skill={currentSkill}
            onChanged={(next) => setCurrentSkill((existing) => ({ ...next, files: existing.files }))}
            trigger={
              <Button
                size="sm"
                variant={currentSkill.installed ? "outline" : "default"}
                className="gap-1.5 font-normal!"
              >
                {currentSkill.installed ? <Pencil className="size-3.5" /> : <Plus className="size-3.5" />}
                {currentSkill.installed ? "Manage" : "Add"}
              </Button>
            }
          />
        </div>
      </header>

      {editOpen && (
        <section className="mb-6 rounded-lg border border-border bg-card p-4">
          <div className={cn("grid gap-3", dense ? "grid-cols-1" : "lg:grid-cols-2")}>
            <label className="grid gap-1 text-xs font-medium text-foreground">
              Name
              <Input
                value={editForm.name}
                onChange={(event) => setEditForm((current) => ({ ...current, name: event.target.value }))}
              />
            </label>
            <label className="grid gap-1 text-xs font-medium text-foreground">
              Category
              <Input
                value={editForm.category}
                onChange={(event) => setEditForm((current) => ({ ...current, category: event.target.value }))}
              />
            </label>
            <label className={cn("grid gap-1 text-xs font-medium text-foreground", !dense && "lg:col-span-2")}>
              Description
              <Input
                value={editForm.description}
                onChange={(event) => setEditForm((current) => ({ ...current, description: event.target.value }))}
              />
            </label>
            <label className="grid gap-1 text-xs font-medium text-foreground">
              Visibility
              <Select
                value={editForm.visibility}
                onValueChange={(next) =>
                  setEditForm((current) => ({ ...current, visibility: next as EditForm["visibility"] }))
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="private">Private</SelectItem>
                  <SelectItem value="team">Team</SelectItem>
                  {currentSkill.visibility === "public" ? <SelectItem value="public">Public</SelectItem> : null}
                </SelectContent>
              </Select>
            </label>
            <label className="grid gap-1 text-xs font-medium text-foreground">
              Tags
              <Input
                value={editForm.tags}
                onChange={(event) => setEditForm((current) => ({ ...current, tags: event.target.value }))}
              />
            </label>
            <label className={cn("grid gap-1 text-xs font-medium text-foreground", !dense && "lg:col-span-2")}>
              Long description
              <Textarea
                value={editForm.longDescription}
                onChange={(event) => setEditForm((current) => ({ ...current, longDescription: event.target.value }))}
                rows={3}
              />
            </label>
            <div className={cn(!dense && "lg:col-span-2")}>
              <SkillCoverEditor
                skill={currentSkill}
                onChange={(next) => setCurrentSkill((existing) => ({ ...next, files: existing.files }))}
              />
            </div>
          </div>
          <p className="mt-3 text-xs text-muted-foreground">
            Editing skill details. File contents are editable directly below and save automatically as you type.
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" disabled={editBusy} onClick={cancelEditing}>
              Cancel
            </Button>
            <Button type="button" size="sm" disabled={editBusy} onClick={() => void handleSaveEdit()}>
              Save changes
            </Button>
          </div>
        </section>
      )}

      <div className="mb-6 empty:hidden">
        <SkillCoverStage
          ownerId={currentSkill.id}
          title={currentSkill.name}
          preview={skillCoverPreview(currentSkill)}
        />
      </div>

      <section
        className={cn("mb-6 grid gap-3", dense ? "grid-cols-2 @2xl:grid-cols-4" : "sm:grid-cols-2 lg:grid-cols-4")}
      >
        <StatCard icon={Heart} label="Likes" value={currentSkill.likesCount} />
        <StatCard icon={Users} label="Enabled" value={currentSkill.installsCount} />
        <StatCard icon={CirclePlay} label="Runs" value={currentSkill.runsCount} />
        <StatCard icon={UserCheck} label="Active users" value={currentSkill.activeUsersCount} />
      </section>

      <section className="space-y-4">
        {descriptionHtml && (
          <div
            // biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by our own escape-first markdown parser; no user HTML pass-through.
            dangerouslySetInnerHTML={{ __html: descriptionHtml }}
            className="prose-design-md rounded-lg border border-border bg-background p-5 text-sm text-foreground"
          />
        )}

        {filesUnavailable ? (
          <p
            role="status"
            className="flex items-center gap-2 rounded-lg border border-border bg-muted px-3 py-2 text-xs text-muted-foreground"
          >
            <FileText className="size-4" aria-hidden />
            Files unavailable
          </p>
        ) : null}

        <div
          aria-hidden={filesUnavailable}
          className={cn("grid gap-4", filesUnavailable && "hidden", dense ? "@2xl:grid-cols-4" : "lg:grid-cols-4")}
        >
          <div
            className={cn(
              "overflow-hidden rounded-lg border border-border bg-background",
              dense ? "@2xl:col-span-1" : "lg:col-span-1",
            )}
          >
            <div className="border-b border-border px-4 py-3 text-sm font-medium text-foreground">Files</div>
            <div className="max-h-96 overflow-y-auto p-2">
              <SkillFileTree nodes={fileTree} activeFile={activeFile} onSelect={selectFile} />
            </div>
          </div>
          <div
            ref={contentPaneRef}
            className={cn(
              "overflow-hidden rounded-lg border border-border bg-background scroll-mt-4",
              dense ? "@2xl:col-span-3" : "lg:col-span-3",
            )}
          >
            <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
              <span className="truncate text-sm font-medium text-foreground">{activePath}</span>
              <div className="flex items-center gap-1.5">
                <div
                  role="group"
                  aria-label="File view mode"
                  className="flex items-center gap-1 rounded-md border border-border bg-muted p-0.5 text-xs"
                >
                  <button
                    type="button"
                    onClick={() => setContentView("rendered")}
                    aria-pressed={contentView === "rendered"}
                    className={cn(
                      "rounded px-2 py-0.5 font-medium transition-colors",
                      contentView === "rendered"
                        ? "bg-card text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    Rendered
                  </button>
                  <button
                    type="button"
                    onClick={() => setContentView("raw")}
                    aria-pressed={contentView === "raw"}
                    className={cn(
                      "rounded px-2 py-0.5 font-medium transition-colors",
                      contentView === "raw" ? "bg-card text-foreground" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    Raw
                  </button>
                </div>
                {canEdit && fileSaveError ? (
                  <button
                    type="button"
                    onClick={() => void persistFiles()}
                    className="flex items-center gap-1 text-xs font-medium text-destructive hover:underline"
                  >
                    Couldn’t save — retry
                  </button>
                ) : null}
              </div>
            </div>
            {canEdit && contentView === "raw" ? (
              <textarea
                value={draftFiles[activePath] ?? ""}
                onChange={(event) => setDraftFiles((current) => ({ ...current, [activePath]: event.target.value }))}
                spellCheck={false}
                className="block max-h-96 min-h-96 w-full resize-y overflow-auto whitespace-pre-wrap border-0 bg-muted/40 p-4 font-mono text-sm leading-6 text-foreground outline-none focus-visible:ring-0"
              />
            ) : canEdit && contentView === "rendered" ? (
              <div
                key={`rendered-edit:${activePath}:${fileResetNonce}`}
                contentEditable
                suppressContentEditableWarning
                onInput={handleRenderedInput}
                ref={(node) => {
                  if (node && node.dataset.initialized !== "true") {
                    node.innerHTML = renderMarkdown(stripFrontmatter(draftFiles[activePath] ?? ""));
                    node.dataset.initialized = "true";
                  }
                }}
                className="prose-design-md max-h-96 overflow-y-auto p-5 text-sm text-foreground outline-none"
              />
            ) : contentView === "rendered" ? (
              <div
                // biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by our own escape-first markdown parser; no user HTML pass-through.
                dangerouslySetInnerHTML={{ __html: fileHtml }}
                className="prose-design-md max-h-96 overflow-y-auto p-5 text-sm text-foreground"
              />
            ) : (
              <pre className="max-h-96 overflow-auto whitespace-pre-wrap bg-muted/40 p-4 font-mono text-sm leading-6 text-foreground">
                {file?.content ?? ""}
              </pre>
            )}
          </div>
        </div>
      </section>
    </>
  );
}

function SkillFileTree({
  nodes,
  activeFile,
  onSelect,
}: {
  nodes: SkillFileTreeNode[];
  activeFile: string;
  onSelect: (path: string) => void;
}) {
  return (
    <ul className="space-y-0.5">
      {nodes.map((node) =>
        node.type === "folder" ? (
          <li key={`folder:${node.name}`}>
            <div className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground">
              <Folder className="size-4 shrink-0" aria-hidden />
              <span className="truncate">{node.name}</span>
            </div>
            <div className="pl-3">
              <SkillFileTree nodes={node.children} activeFile={activeFile} onSelect={onSelect} />
            </div>
          </li>
        ) : (
          <li key={node.path}>
            <button
              type="button"
              onClick={() => onSelect(node.path)}
              className={cn(
                "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors",
                node.path === activeFile ? "bg-accent text-accent-foreground" : "text-foreground hover:bg-muted",
              )}
            >
              <FileText className="size-4 shrink-0" aria-hidden />
              <span className="truncate">{node.name}</span>
            </button>
          </li>
        ),
      )}
    </ul>
  );
}

function StatCard({ icon: Icon, label, value }: { icon: LucideIcon; label: string; value: number }) {
  return (
    <div className="rounded-lg border border-border bg-background px-4 py-3">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Icon className="size-4" aria-hidden />
        {label}
      </div>
      <div className="mt-2 text-xl font-semibold text-foreground tabular-nums">{value}</div>
    </div>
  );
}
