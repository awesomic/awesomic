import { BookOpen, CirclePlay, Heart, Search, ShieldCheck, Users } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import type { Skill, SkillSortKey, SkillSourceKind } from "@/api/skills";
import { SkillConnectDialog } from "@/components/connect/ConnectDialog";
import { GithubIcon } from "@/components/icons";
import {
  Badge,
  Button,
  Card,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { SKILL_CATEGORIES } from "@/lib/skills-stub";
import { DocsLink } from "../docs/DocsLink";

type SourceFilter = "all" | SkillSourceKind;
type InstalledFilter = "all" | "installed" | "not_installed";

const SOURCE_OPTIONS: readonly { value: SourceFilter; label: string }[] = [
  { value: "all", label: "All sources" },
  { value: "system", label: "Awesomic" },
  { value: "manual", label: "Team" },
  { value: "github", label: "GitHub" },
];

const INSTALLED_OPTIONS: readonly { value: InstalledFilter; label: string }[] = [
  { value: "all", label: "All skills" },
  { value: "installed", label: "Installed" },
  { value: "not_installed", label: "Not installed" },
];

const SORT_OPTIONS: readonly { value: SkillSortKey; label: string }[] = [
  { value: "popular", label: "Popular" },
  { value: "most_used", label: "Most used" },
  { value: "recently_updated", label: "Recently updated" },
  { value: "new", label: "New" },
  { value: "created_by_me", label: "Created by me" },
];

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

function sortSkills(list: readonly Skill[], sort: SkillSortKey): readonly Skill[] {
  const copy = [...list];
  switch (sort) {
    case "popular":
      copy.sort((a, b) => b.likesCount - a.likesCount || b.installsCount - a.installsCount);
      break;
    case "most_used":
      copy.sort((a, b) => b.runsCount - a.runsCount || b.likesCount - a.likesCount);
      break;
    case "recently_updated":
      copy.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      break;
    case "new":
      copy.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      break;
    case "created_by_me":
      break;
  }
  return copy;
}

export function SkillsBrowser({
  skills,
  loading,
  error,
  taskId,
  projectId,
  fromPath,
  likeBusyId,
  onToggleLike,
  onChanged,
  onOpenSkill,
  dense = false,
}: {
  skills: readonly Skill[];
  loading: boolean;
  error: Error | null;
  taskId: string | null;
  taskName?: string | null;
  projectId: string | null;
  fromPath: string | null;
  likeBusyId: string | null;
  onToggleLike: (skill: Skill) => void;
  onChanged: (skill: Skill) => void;
  onOpenSkill?: ((skill: Skill) => void) | undefined;
  dense?: boolean;
}) {
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<string>("all");
  const [source, setSource] = useState<SourceFilter>("all");
  const [installed, setInstalled] = useState<InstalledFilter>("all");
  const [sort, setSort] = useState<SkillSortKey>("popular");

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const matched = skills.filter((s) => {
      if (category !== "all" && s.category !== category) return false;
      if (source !== "all" && s.sourceKind !== source) return false;
      if (installed === "installed" && !s.installed) return false;
      if (installed === "not_installed" && s.installed) return false;
      if (!q) return true;
      const hay = `${s.name} ${s.description} ${s.tags.join(" ")}`.toLowerCase();
      return hay.includes(q);
    });
    return sortSkills(matched, sort);
  }, [skills, search, category, source, installed, sort]);

  return (
    <div className={cn(dense && "@container")}>
      <section className={cn("mb-6 gap-3", dense ? "flex flex-wrap" : "grid lg:grid-cols-[1fr_auto_auto_auto_auto]")}>
        <label className={cn("relative", dense && "order-last min-w-32 flex-1")}>
          <Search
            aria-hidden
            className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/60"
          />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search skills"
            aria-label="Search skills"
            className="pl-8!"
          />
        </label>
        <Select value={installed} onValueChange={(v) => setInstalled(v as InstalledFilter)}>
          <SelectTrigger aria-label="Filter installed" className={cn(dense ? "min-w-32 shrink-0" : "min-w-36")}>
            <SelectValue placeholder="All skills" />
          </SelectTrigger>
          <SelectContent position="popper" align="end">
            {INSTALLED_OPTIONS.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={category} onValueChange={setCategory}>
          <SelectTrigger aria-label="Filter category" className={cn(dense ? "min-w-36 shrink-0" : "min-w-44")}>
            <SelectValue placeholder="All categories" />
          </SelectTrigger>
          <SelectContent position="popper" align="end">
            <SelectItem value="all">All categories</SelectItem>
            {SKILL_CATEGORIES.map((c) => (
              <SelectItem key={c} value={c}>
                {c}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={source} onValueChange={(v) => setSource(v as SourceFilter)}>
          <SelectTrigger aria-label="Filter source" className={cn(dense ? "min-w-32 shrink-0" : "min-w-36")}>
            <SelectValue placeholder="All sources" />
          </SelectTrigger>
          <SelectContent position="popper" align="end">
            {SOURCE_OPTIONS.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={sort} onValueChange={(v) => setSort(v as SkillSortKey)}>
          <SelectTrigger aria-label="Sort skills" className={cn(dense ? "min-w-32 shrink-0" : "min-w-40")}>
            <SelectValue placeholder="Popular" />
          </SelectTrigger>
          <SelectContent position="popper" align="end">
            {SORT_OPTIONS.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </section>

      {error && !loading ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-6 py-12 text-center">
          <p className="font-heading text-sm font-semibold text-foreground">Skills could not load</p>
          <p className="mt-1 text-sm text-muted-foreground">{error.message}</p>
        </div>
      ) : loading ? (
        <div className="rounded-lg border border-dashed border-border bg-muted px-6 py-12 text-center">
          <p className="text-sm text-muted-foreground">Loading skills…</p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-muted px-6 py-12 text-center">
          <p className="font-heading text-sm font-semibold text-foreground">No skills match</p>
          <p className="mt-1 text-sm text-muted-foreground">Try a different search, filter, or sort.</p>
          {skills.length === 0 ? (
            <DocsLink topic="skills" className="mt-3">
              Learn how skills work
            </DocsLink>
          ) : null}
        </div>
      ) : (
        <ul
          className={cn(
            "grid gap-3",
            dense ? "grid-cols-1 @lg:grid-cols-2 @3xl:grid-cols-3" : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
          )}
        >
          {filtered.map((skill) => (
            <li key={skill.slug}>
              <SkillCard
                skill={skill}
                taskId={taskId}
                projectId={projectId}
                fromPath={fromPath}
                likeBusy={likeBusyId === skill.id}
                onToggleLike={onToggleLike}
                onChanged={onChanged}
                onOpenSkill={onOpenSkill}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SkillCard({
  skill,
  taskId,
  projectId,
  fromPath,
  likeBusy,
  onToggleLike,
  onChanged,
  onOpenSkill,
}: {
  skill: Skill;
  taskId: string | null;
  projectId: string | null;
  fromPath: string | null;
  likeBusy: boolean;
  onToggleLike: (skill: Skill) => void;
  onChanged: (skill: Skill) => void;
  onOpenSkill?: ((skill: Skill) => void) | undefined;
}) {
  const qs = new URLSearchParams();
  if (projectId) qs.set("project", projectId);
  if (taskId) qs.set("task", taskId);
  const contextQuery = qs.toString();
  const enabled = skill.installed;
  const openClassName =
    "flex min-w-0 flex-1 flex-col gap-3 px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";
  const openBody = (
    <>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <span className="line-clamp-1 text-xs font-medium text-foreground">{skill.name}</span>
          <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{skill.description}</p>
        </div>
        <Badge variant="outline" className="shrink-0">
          {skill.category}
        </Badge>
      </div>
      <div className="mt-auto flex flex-wrap items-center gap-1.5">
        <Badge variant="secondary">
          <SourceIcon kind={skill.sourceKind} className="size-2.5" />
          {SOURCE_LABEL[skill.sourceKind]}
        </Badge>
        <Badge variant="outline">{skill.scopeLabel}</Badge>
        {skill.verified && (
          <Badge variant="success">
            <ShieldCheck className="size-2.5" />
            Verified
          </Badge>
        )}
      </div>
    </>
  );

  return (
    <Card
      size="sm"
      padding="none"
      aria-label={`Skill ${skill.name}, ${skill.category}`}
      data-skill-slug={skill.slug}
      className="group h-full transition-[transform,box-shadow,background-color] duration-150 ease-[var(--ease-out)] hover:bg-muted hover:-translate-y-px hover:shadow-sm active:scale-[0.99] active:translate-y-0"
    >
      {onOpenSkill ? (
        <button type="button" onClick={() => onOpenSkill(skill)} className={openClassName}>
          {openBody}
        </button>
      ) : (
        <Link
          to={`/skills/${skill.slug}${contextQuery ? `?${contextQuery}` : ""}`}
          state={fromPath ? { from: fromPath } : undefined}
          className={openClassName}
        >
          {openBody}
        </Link>
      )}
      <div className="flex shrink-0 items-center justify-between gap-3 border-t border-foreground/10 px-3 py-2">
        <SkillConnectDialog
          skill={skill}
          onChanged={onChanged}
          trigger={
            <Button size="sm" variant={enabled ? "outline" : "default"} className="font-normal!">
              {enabled ? "Manage" : "Add"}
            </Button>
          }
        />
        <div className="flex items-center gap-x-3 text-xs text-muted-foreground tabular-nums">
          <span className="inline-flex items-center gap-1">
            <CirclePlay className="size-3.5" />
            {skill.runsCount}
          </span>
          <span className="inline-flex items-center gap-1">
            <Users className="size-3.5" />
            {skill.installsCount}
          </span>
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              onToggleLike(skill);
            }}
            disabled={likeBusy}
            aria-label={`Like ${skill.name}`}
            aria-pressed={skill.likedByMe}
            className="inline-flex items-center gap-1 rounded outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Heart className={cn("size-3.5", skill.likedByMe && "fill-current text-foreground")} />
            {skill.likesCount}
          </button>
        </div>
      </div>
    </Card>
  );
}
