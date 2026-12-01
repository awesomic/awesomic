import { MessageSquareText, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import type { Skill, SkillKind } from "@/api/skills";
import { CreateSkillDialog } from "@/components/skills/CreateSkillDialog";
import { SkillCoverThumb, skillCoverPreview } from "@/components/skills/skill-cover-media";
import { Button, cn, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Skeleton } from "@/components/ui";
import { useSkills } from "@/hooks/useSkills";
import { queueExploreAttachment } from "@/lib/explore-cards";
import { TABLET_TOUCH_BUTTON } from "@/lib/tablet-touch";
import { useAuthStore } from "@/stores/auth-store";
import { useProjectStore } from "@/stores/project-store";
import { ExploreEmpty } from "./ExploreEmpty";
import { ExploreRow } from "./ExploreRow";

const SKELETON_KEYS = ["skill-1", "skill-2", "skill-3", "skill-4", "skill-5", "skill-6"];

function skillHref(skill: Skill): string {
  const segment = skill.kind === "prompt" ? "prompts" : "skills";
  return `/explore/${segment}/${encodeURIComponent(skill.kind === "prompt" ? skill.id : skill.slug)}`;
}

function skillRow(skill: Skill) {
  const isPrompt = skill.kind === "prompt";
  const preview = skillCoverPreview(skill);
  return (
    <ExploreRow
      key={skill.id}
      title={skill.name}
      description={skill.description}
      media={<SkillCoverThumb kind={skill.kind} preview={preview} slug={skill.slug || skill.id} />}
      size="lg"
      useLabel={isPrompt ? "Use in message" : "Add to message"}
      onUse={() =>
        queueExploreAttachment({
          kind: isPrompt ? "prompt" : "skill",
          ref: skill.id,
          title: skill.name,
          preview,
          meta: { versionId: skill.latestVersionId, connected: skill.installed },
        })
      }
      previewHref={skillHref(skill)}
    />
  );
}

export function ExploreSkills({ query = "" }: { query?: string }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const user = useAuthStore((state) => state.user);
  const projectId = useProjectStore((state) => state.activeProjectId);
  const promptOnly = searchParams.get("category") === "prompts";
  const selectedCategory = promptOnly ? null : searchParams.get("category");
  const kind: SkillKind = promptOnly ? "prompt" : "skill";
  const sort = searchParams.get("sort") === "new" ? "new" : "popular";
  const added = searchParams.get("added") === "1";
  const skillLoad = useSkills({ kind: "skill", q: query, sort, installed: added, projectId });
  const promptLoad = useSkills({ kind: "prompt", q: query, sort, installed: added, projectId });
  const [createKind, setCreateKind] = useState<SkillKind | null>(null);
  const [created, setCreated] = useState<readonly Skill[]>([]);
  const visibleSkills = useMemo(() => {
    const loaded = promptOnly ? promptLoad.skills : [...skillLoad.skills, ...promptLoad.skills];
    const byId = new Map([...created, ...loaded].map((skill) => [skill.id, skill]));
    return [...byId.values()].filter((skill) => !selectedCategory || skill.category === selectedCategory);
  }, [created, promptLoad.skills, promptOnly, selectedCategory, skillLoad.skills]);
  const loading = skillLoad.loading || promptLoad.loading;
  const error = skillLoad.error ?? promptLoad.error;
  const categories = useMemo(
    () => [...new Set([...skillLoad.skills, ...created].map((skill) => skill.category).filter(Boolean))].sort(),
    [created, skillLoad.skills],
  );
  const teamSkills = visibleSkills.filter(
    (skill) => skill.visibility === "private" || skill.visibility === "team" || Boolean(skill.ownerTeamId),
  );
  const discoverSkills = visibleSkills.filter((skill) => !teamSkills.includes(skill));
  const patch = (key: string, value: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set(key, value);
    else next.delete(key);
    setSearchParams(next);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 not-phone:flex-row not-phone:items-center not-phone:justify-between">
        <div
          data-testid="explore-skill-categories"
          className="flex w-full flex-nowrap gap-1.5 overflow-x-auto pb-1 [scrollbar-width:none] not-phone:w-auto"
        >
          <Button
            variant={!promptOnly && !selectedCategory ? "secondary" : "outline"}
            size="sm"
            className={TABLET_TOUCH_BUTTON}
            onClick={() => patch("category", null)}
          >
            All
          </Button>
          <Button
            variant={promptOnly ? "secondary" : "outline"}
            size="sm"
            className={TABLET_TOUCH_BUTTON}
            onClick={() => patch("category", "prompts")}
          >
            Prompts
          </Button>
          {categories.map((category) => (
            <Button
              key={category}
              variant={selectedCategory === category ? "secondary" : "outline"}
              size="sm"
              className={TABLET_TOUCH_BUTTON}
              onClick={() => patch("category", category)}
            >
              {category}
            </Button>
          ))}
          {user ? (
            <Button
              variant={added ? "secondary" : "outline"}
              size="sm"
              className={TABLET_TOUCH_BUTTON}
              onClick={() => patch("added", added ? null : "1")}
            >
              Added
            </Button>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {promptOnly ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setCreateKind("prompt")}
              className={cn("gap-1.5", TABLET_TOUCH_BUTTON)}
            >
              <MessageSquareText className="size-4" />
              <Plus className="size-3" />
              New prompt
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setCreateKind("skill")}
              className={cn("gap-1.5", TABLET_TOUCH_BUTTON)}
            >
              <Plus className="size-4" /> New skill
            </Button>
          )}
          <Select value={sort} onValueChange={(value) => patch("sort", value === "popular" ? null : value)}>
            <SelectTrigger aria-label="Sort skills" className="min-w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="popular">Popular</SelectItem>
              <SelectItem value="new">Newest</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {loading ? (
        <div
          role="status"
          aria-label={`Loading ${promptOnly ? "prompts" : "skills"}`}
          className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
        >
          {SKELETON_KEYS.map((key) => (
            <Skeleton key={key} className="h-20 rounded-lg" />
          ))}
        </div>
      ) : error ? (
        <ExploreEmpty title={`Couldn't load ${promptOnly ? "prompts" : "skills"}`} description={error.message} />
      ) : visibleSkills.length === 0 ? (
        <ExploreEmpty
          title={promptOnly ? "No prompts yet" : "No skills yet"}
          action={{ label: promptOnly ? "New prompt" : "New skill", onClick: () => setCreateKind(kind) }}
        />
      ) : (
        <div className="space-y-6">
          {user && teamSkills.length > 0 ? (
            <section aria-labelledby="explore-team-skills">
              <h3 id="explore-team-skills" className="mb-2 text-sm font-semibold">
                Your team
              </h3>
              <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{teamSkills.map((skill) => skillRow(skill))}</ul>
            </section>
          ) : null}
          {discoverSkills.length > 0 ? (
            <section aria-labelledby="explore-discover-skills">
              <h3 id="explore-discover-skills" className="mb-2 text-sm font-semibold">
                Discover
              </h3>
              <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {discoverSkills.map((skill) => skillRow(skill))}
              </ul>
            </section>
          ) : null}
        </div>
      )}
      <CreateSkillDialog
        kind={createKind ?? kind}
        open={createKind !== null}
        onOpenChange={(open) => !open && setCreateKind(null)}
        onCreated={(skill) => setCreated((current) => [skill, ...current.filter((entry) => entry.id !== skill.id)])}
      />
    </div>
  );
}
