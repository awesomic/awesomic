import type { ReactElement } from "react";

import { ModelHintTags } from "@/components/settings/ModelHintTags";
import { VideoModelLogo } from "@/components/settings/VideoModelLogo";
import { Badge, Label, RadioGroupItem } from "@/components/ui";
import { cn } from "@/lib/utils";
import type { VideoModelOption as VideoModelOptionDef } from "@/lib/video-models";

export interface VideoModelOptionProps {
  model: VideoModelOptionDef;
  id: string;
  selected: boolean;
  /**
   * Why this model cannot be picked, or undefined when it can. A model the
   * team's owner has forbidden stays listed — removing the saved one would make
   * a different model silently look chosen — but it must not look selectable.
   */
  blockedReason?: string;
}

export function VideoModelOption({ model, id, selected, blockedReason }: VideoModelOptionProps): ReactElement {
  const resolutions = model.resolutions.join(" / ");
  const specs = [resolutions, model.durationLabel, model.hasAudio ? "Audio" : "No audio"].join(" · ");

  return (
    <Label
      htmlFor={id}
      {...(blockedReason ? { title: blockedReason } : {})}
      className={cn(
        "flex min-w-0 items-start rounded-md border border-border p-3 transition-colors",
        selected ? "bg-muted" : "bg-background",
        blockedReason ? "cursor-not-allowed opacity-50" : "cursor-pointer",
        !selected && !blockedReason && "hover:bg-muted/60",
      )}
    >
      {/* The tile already dims a blocked model; the item's own disabled dim
          would stack to ~25% and hide which model is saved. The title on the
          item is what screen readers announce as the reason. */}
      <RadioGroupItem
        id={id}
        value={model.id}
        disabled={Boolean(blockedReason)}
        {...(blockedReason ? { title: blockedReason } : {})}
        className="mt-1 disabled:opacity-100"
      />
      <VideoModelLogo model={model} />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-sm font-medium text-foreground">{model.label}</span>
          <Badge variant="outline" size="sm">
            {model.providerLabel}
          </Badge>
          <ModelHintTags hint={model.hint} />
        </span>
        <span className="mt-1 block truncate font-mono text-xs font-normal text-muted-foreground">{specs}</span>
        <span className="mt-1 block text-xs font-normal leading-5 text-muted-foreground">{model.description}</span>
      </span>
    </Label>
  );
}
