import { Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import {
  removeSkillCover,
  SKILL_COVER_ACCEPT,
  type Skill,
  skillCoverUploadErrorMessage,
  skillCoverValidationError,
  uploadSkillCover,
} from "@/api/skills";
import { CoverUploadField } from "@/components/gallery/cover-upload-field";
import { Button } from "@/components/ui";
import { skillCoverPreview, skillCoverSrc } from "./skill-cover-media";

const COVER_DESCRIPTION = "A picture or short clip shown on the skill's card and page.";

function useObjectUrl(file: File | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!file) {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(file);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [file]);
  return url;
}

/**
 * Optional cover picker; the parent decides when to upload the picked file.
 * A file outside the cover allowlist never reaches `onSelect`: it goes to `onInvalid` with the field error.
 */
export function SkillCoverField({
  file,
  error,
  onSelect,
  onInvalid,
  currentUrl = null,
  currentKind = "image",
}: {
  file: File | null;
  error: string | null;
  onSelect: (file: File | null) => void;
  onInvalid: (message: string) => void;
  currentUrl?: string | null;
  currentKind?: "image" | "video";
}) {
  const previewUrl = useObjectUrl(file);
  const kind = file ? (file.type.toLowerCase().startsWith("video/") ? "video" : "image") : currentKind;
  return (
    <CoverUploadField
      label="Cover"
      description={COVER_DESCRIPTION}
      accept={SKILL_COVER_ACCEPT}
      kind={kind}
      file={file}
      previewUrl={previewUrl}
      error={error}
      onSelect={(next) => {
        const problem = next ? skillCoverValidationError(next) : null;
        if (problem) onInvalid(problem);
        else onSelect(next);
      }}
      currentUrl={currentUrl}
      optional
    />
  );
}

/** Edit-form cover: a picked file uploads at once, and an existing cover can be removed. */
export function SkillCoverEditor({ skill, onChange }: { skill: Skill; onChange: (skill: Skill) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cover = skillCoverPreview(skill);
  const currentPath = cover.kind === "video" ? (cover.poster ?? cover.url) : cover.url;
  const currentKind = cover.kind === "video" && !cover.poster ? "video" : "image";

  async function run(action: () => Promise<{ skill: Skill }>) {
    setBusy(true);
    setError(null);
    try {
      onChange((await action()).skill);
    } catch (err) {
      setError(skillCoverUploadErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-2">
      <SkillCoverField
        file={null}
        error={error}
        onSelect={(file) => {
          if (file && !busy) void run(() => uploadSkillCover(skill.id, file));
        }}
        onInvalid={setError}
        currentUrl={skillCoverSrc(currentPath)}
        currentKind={currentKind}
      />
      {cover.kind !== "none" ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="justify-self-start gap-1.5"
          disabled={busy}
          onClick={() => void run(() => removeSkillCover(skill.id))}
        >
          <Trash2 className="size-3.5" />
          Remove cover
        </Button>
      ) : null}
      {busy ? (
        <p role="status" className="text-xs text-muted-foreground">
          Saving cover…
        </p>
      ) : null}
    </div>
  );
}
