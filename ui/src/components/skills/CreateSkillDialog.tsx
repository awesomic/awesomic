import { useCallback, useState } from "react";
import { toast } from "sonner";
import {
  createSkill,
  type Skill,
  type SkillKind,
  skillCoverUploadErrorMessage,
  splitSkillTags,
  type UserSkillVisibility,
  uploadSkillCover,
} from "@/api/skills";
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
  Textarea,
} from "@/components/ui";
import { SkillCoverField } from "./skill-cover-field";

interface CreateSkillForm {
  name: string;
  description: string;
  content: string;
  visibility: UserSkillVisibility;
  category: string;
  tags: string;
}

function initialForm(kind: SkillKind): CreateSkillForm {
  return {
    name: "",
    description: "",
    content: "",
    visibility: kind === "prompt" ? "team" : "private",
    category: kind === "prompt" ? "Prompts" : "Custom",
    tags: "",
  };
}

interface CreateSkillDialogProps {
  kind: SkillKind;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId?: string | null;
  onCreated?: (skill: Skill) => void;
}

export function CreateSkillDialog({ kind, open, onOpenChange, projectId = null, onCreated }: CreateSkillDialogProps) {
  const [form, setForm] = useState(() => initialForm(kind));
  const [busy, setBusy] = useState(false);
  const [coverFile, setCoverFile] = useState<File | null>(null);
  const [coverError, setCoverError] = useState<string | null>(null);
  // Set once the skill exists but its cover upload failed: submit then retries only the upload.
  const [createdSkill, setCreatedSkill] = useState<Skill | null>(null);
  const noun = kind === "prompt" ? "prompt" : "skill";
  const canSubmit = Boolean(form.name.trim() && form.content.trim() && (kind === "prompt" || form.description.trim()));

  const reset = useCallback(() => {
    setForm(initialForm(kind));
    setCoverFile(null);
    setCoverError(null);
    setCreatedSkill(null);
  }, [kind]);

  const close = useCallback(() => {
    if (busy) return;
    if (createdSkill) reset();
    onOpenChange(false);
  }, [busy, createdSkill, onOpenChange, reset]);

  /** Uploads the picked cover; on failure the skill stays and the field shows why. */
  const attachCover = useCallback(
    async (skill: Skill): Promise<Skill | null> => {
      if (!coverFile) return skill;
      try {
        return (await uploadSkillCover(skill.id, coverFile)).skill;
      } catch (error) {
        setCreatedSkill(skill);
        setCoverError(skillCoverUploadErrorMessage(error));
        return null;
      }
    },
    [coverFile],
  );

  const submit = useCallback(async () => {
    if (!canSubmit) return;
    setBusy(true);
    setCoverError(null);
    try {
      if (createdSkill) {
        const withCover = await attachCover(createdSkill);
        if (!withCover) return;
        onCreated?.(withCover);
        reset();
        onOpenChange(false);
        return;
      }
      const result = await createSkill({
        name: form.name.trim(),
        description:
          kind === "prompt" ? form.description.trim() || form.content.trim().slice(0, 160) : form.description,
        content: form.content,
        kind,
        visibility: form.visibility,
        category: form.category,
        tags: splitSkillTags(form.tags),
        projectId,
      });
      const withCover = await attachCover(result.skill);
      onCreated?.(withCover ?? result.skill);
      if (!withCover) return;
      reset();
      onOpenChange(false);
      toast.success(projectId ? `${result.skill.name} created and enabled` : `${result.skill.name} created`);
    } catch (error) {
      toast.error(`Could not create ${noun}: ${error instanceof Error ? error.message : "unknown error"}`);
    } finally {
      setBusy(false);
    }
  }, [attachCover, canSubmit, createdSkill, form, kind, noun, onCreated, onOpenChange, projectId, reset]);

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New {noun}</DialogTitle>
          <DialogDescription>
            {kind === "prompt"
              ? "Save a reusable prompt for your team or the community."
              : "Create reusable instructions for Studio."}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-xs font-medium text-foreground">
            {kind === "prompt" ? "Title" : "Name"}
            <Input
              value={form.name}
              onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
              placeholder={kind === "prompt" ? "Write a clear launch brief" : "Launch QA checklist"}
            />
          </label>
          {kind === "skill" && (
            <label className="grid gap-1 text-xs font-medium text-foreground">
              Category
              <Input
                value={form.category}
                onChange={(event) => setForm((current) => ({ ...current, category: event.target.value }))}
                placeholder="Project Ops"
              />
            </label>
          )}
          {kind === "skill" && (
            <label className="grid gap-1 text-xs font-medium text-foreground sm:col-span-2">
              Description
              <Input
                value={form.description}
                onChange={(event) => setForm((current) => ({ ...current, description: event.target.value }))}
                placeholder="Reusable review rules for launch work"
              />
            </label>
          )}
          <label className="grid gap-1 text-xs font-medium text-foreground">
            Visibility
            <Select
              value={form.visibility}
              onValueChange={(visibility) =>
                setForm((current) => ({ ...current, visibility: visibility as UserSkillVisibility }))
              }
            >
              <SelectTrigger>
                <SelectValue placeholder="Visibility" />
              </SelectTrigger>
              <SelectContent position="popper" align="end">
                {kind === "skill" && <SelectItem value="private">Private</SelectItem>}
                <SelectItem value="team">Team</SelectItem>
              </SelectContent>
            </Select>
          </label>
          {kind === "skill" && (
            <label className="grid gap-1 text-xs font-medium text-foreground">
              Tags
              <Input
                value={form.tags}
                onChange={(event) => setForm((current) => ({ ...current, tags: event.target.value }))}
                placeholder="qa, launch"
              />
            </label>
          )}
          <label className="grid gap-1 text-xs font-medium text-foreground sm:col-span-2">
            {kind === "prompt" ? "Prompt" : "SKILL.md"}
            <Textarea
              value={form.content}
              onChange={(event) => setForm((current) => ({ ...current, content: event.target.value }))}
              rows={10}
              maxLength={kind === "prompt" ? 8192 : undefined}
              placeholder={
                kind === "prompt"
                  ? "Write the exact prompt people will use…"
                  : "# Launch QA checklist\n\nUse this skill when..."
              }
            />
          </label>
          <div className="sm:col-span-2">
            <SkillCoverField
              file={coverFile}
              error={coverError}
              onSelect={(file) => {
                setCoverFile(file);
                setCoverError(null);
              }}
              onInvalid={(message) => {
                setCoverFile(null);
                setCoverError(message);
              }}
            />
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close} disabled={busy}>
            {createdSkill ? "Skip cover" : "Cancel"}
          </Button>
          <Button type="button" onClick={() => void submit()} disabled={busy || !canSubmit}>
            {busy ? "Saving…" : createdSkill ? "Retry cover" : `Create ${noun}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
