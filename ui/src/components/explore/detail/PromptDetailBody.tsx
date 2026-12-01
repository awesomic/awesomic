import { Heart, MessageSquareText, Pencil } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import type { Skill } from "@/api/skills";
import { likeSkill, unlikeSkill } from "@/api/skills";
import { ReportContentButton } from "@/components/content-reports/ReportContentButton";
import { SkillCoverStage, skillCoverPreview } from "@/components/skills/skill-cover-media";
import { Badge, Button } from "@/components/ui";
import { useAuthStore } from "@/stores/auth-store";
import { useComposerAttachmentStore } from "@/stores/composer-attachment-store";
import { ExploreDetailLayout } from "./ExploreDetailLayout";
import { TrustColumn } from "./TrustColumn";

function promptText(skill: Skill): string {
  return skill.files.find((file) => file.path === "SKILL.md")?.content ?? skill.files[0]?.content ?? "";
}

export function PromptDetailBody({ prompt, onEdit }: { prompt: Skill; onEdit?: () => void }) {
  const [current, setCurrent] = useState(prompt);
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const text = promptText(current);
  // Without its text a prompt has nothing to put in a message.
  const hasText = text.trim().length > 0;
  const canEdit = current.sourceKind === "manual" && current.createdBy === userId;
  const usePrompt = () => {
    const result = useComposerAttachmentStore.getState().queue({
      kind: "prompt",
      ref: current.id,
      title: current.name,
      preview: skillCoverPreview(current),
      meta: {
        description: current.description,
        text,
        href: `/explore/prompts/${current.id}`,
        versionId: current.latestVersionId,
      },
    });
    toast(result === "duplicate" ? "Already in your message" : `Added ${current.name} to your message`);
  };
  const toggleLike = async () => {
    const result = current.likedByMe ? await unlikeSkill(current.slug) : await likeSkill(current.slug);
    setCurrent((existing) => ({ ...result.skill, files: existing.files }));
  };
  return (
    <ExploreDetailLayout
      stage={<SkillCoverStage ownerId={current.id} title={current.name} preview={skillCoverPreview(current)} />}
      title={
        <div className="flex items-center gap-3">
          <MessageSquareText className="size-8 text-muted-foreground" />
          <div>
            <h1 className="font-heading text-2xl font-semibold text-foreground">{current.name}</h1>
            <div className="mt-1 flex flex-wrap gap-1.5">
              <Badge variant="secondary">Prompt</Badge>
              {current.visibility === "community" ? <Badge variant="outline">Community</Badge> : null}
            </div>
          </div>
        </div>
      }
      description={current.description}
      body={
        hasText ? (
          <pre className="max-h-[60dvh] overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-muted/40 p-5 font-mono text-sm leading-6 text-foreground">
            {text}
          </pre>
        ) : (
          <p role="status" className="rounded-lg border border-border bg-muted/40 p-5 text-sm text-muted-foreground">
            The prompt text couldn't be loaded. Try again in a moment.
          </p>
        )
      }
      actions={
        <div className="grid gap-2">
          <Button size="lg" onClick={usePrompt} disabled={!hasText}>
            Use in message
          </Button>
          <Button variant="outline" onClick={() => void toggleLike()}>
            <Heart className={current.likedByMe ? "size-4 fill-current" : "size-4"} />
            {current.likedByMe ? "Liked" : "Like"} · {current.likesCount}
          </Button>
          {canEdit && onEdit ? (
            <Button variant="outline" onClick={onEdit}>
              <Pencil className="size-4" />
              Edit
            </Button>
          ) : null}
          <ReportContentButton target={{ type: "skill", id: current.id }} ownerId={current.createdBy} />
        </div>
      }
      trust={
        <TrustColumn
          facts={[
            { label: "Made by", value: current.sourceKind === "system" ? "Awesomic" : "Community" },
            { label: "Visibility", value: current.visibility === "team" ? "Your team" : "Discover" },
            { label: "Category", value: current.category },
          ]}
        />
      }
    />
  );
}
