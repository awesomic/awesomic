import { BookOpen, X } from "lucide-react";
import type { ReactElement } from "react";
import { Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger } from "@/components/ui";
import type { Skill } from "../../api/skills";

export interface SkillTextPreview {
  loading: boolean;
  error: string | null;
  path: string | null;
  text: string | null;
}

interface ComposerSkillChipProps {
  skill: Skill;
  preview: SkillTextPreview | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRemove: () => void;
  onLoadPreview: () => void;
}

export function composerSkillVersionLabel(skill: Skill): string {
  return skill.latestVersionLabel ?? "Version unknown";
}

export function ComposerSkillChip({
  skill,
  preview,
  open,
  onOpenChange,
  onRemove,
  onLoadPreview,
}: ComposerSkillChipProps): ReactElement {
  return (
    <span className="inline-flex h-7 max-w-full items-center overflow-hidden rounded-md border border-border bg-muted text-sm text-foreground">
      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          onOpenChange(nextOpen);
          if (nextOpen) onLoadPreview();
        }}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            className="inline-flex h-full min-w-0 items-center gap-1.5 px-2 text-left hover:bg-accent hover:text-accent-foreground focus:outline-none focus-visible:bg-accent focus-visible:text-accent-foreground"
            aria-label={`Selected skill ${skill.name}. Not loaded until this message is sent.`}
          >
            <BookOpen className="size-3.5 shrink-0" />
            <span className="truncate">{skill.name}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          className="w-80 max-w-[calc(100vw-2rem)] p-0 sm:w-96"
          onOpenAutoFocus={(event) => event.preventDefault()}
        >
          <div className="space-y-3 p-4">
            <PopoverHeader>
              <PopoverTitle>{skill.name}</PopoverTitle>
              <p className="text-xs text-muted-foreground">{`/${skill.slug}`}</p>
              <p className="text-xs text-muted-foreground">{skill.scopeLabel}</p>
              <p className="text-xs text-muted-foreground">{composerSkillVersionLabel(skill)}</p>
            </PopoverHeader>
            {skill.description ? <p className="text-sm leading-6 text-muted-foreground">{skill.description}</p> : null}
            <div className="overflow-hidden rounded-md border border-border bg-muted">
              <div className="flex items-center justify-between border-b border-border px-3 py-2 text-xs">
                <span className="font-medium text-foreground">
                  {preview?.error && !preview.loading ? preview.error : "SKILL.md"}
                </span>
                {preview?.path ? <span className="text-muted-foreground">{preview.path}</span> : null}
              </div>
              <pre
                role="region"
                aria-label={preview?.error && !preview.loading ? preview.error : "SKILL.md"}
                className="max-h-56 overflow-auto whitespace-pre-wrap p-3 text-xs leading-5 text-foreground"
              >
                {preview?.loading
                  ? "Loading SKILL.md…"
                  : preview?.error
                    ? preview.error
                    : preview?.text
                      ? preview.text
                      : ""}
              </pre>
            </div>
          </div>
        </PopoverContent>
      </Popover>
      <button
        type="button"
        onClick={onRemove}
        className="inline-flex h-full w-6 shrink-0 items-center justify-center border-l border-border text-muted-foreground hover:bg-background hover:text-foreground focus:outline-none focus-visible:bg-background focus-visible:text-foreground"
        aria-label={`Remove ${skill.name}`}
      >
        <X className="size-3" />
      </button>
    </span>
  );
}
