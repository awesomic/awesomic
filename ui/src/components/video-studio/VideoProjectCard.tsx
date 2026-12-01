import type { VideoProject } from "@/api/video-studio";
import { TOUCH_ACTION_BUTTON_CLASSNAME } from "@/components/project/FavoriteStarButton";
import { formatRelativeDate } from "@/components/project/GenerationCard";
import { ProjectActionsMenu } from "@/components/project/ProjectActionsMenu";
import { BrandedPreviewPlaceholder } from "@/components/project/preview-placeholder";
import { PROJECT_THUMB_ASPECT_CLASS } from "@/components/project/project-thumb-aspect";
import { Badge, Card } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { INLINE_RENAME_INPUT_CLASS, useInlineRename } from "@/hooks/use-inline-rename";
import { formatPlatformLabel } from "@/lib/video-projects-utils";

const STATUS_BADGE: Record<VideoProject["status"], { label: string; variant: "outline" | "secondary" | "success" }> = {
  draft: { label: "Draft", variant: "outline" },
  exporting: { label: "Exporting", variant: "secondary" },
  ready: { label: "Ready", variant: "success" },
};

export interface VideoProjectCardProps {
  project: VideoProject;
  onRename: (next: string) => void | Promise<void>;
  onDelete: () => void | Promise<void>;
}

/** The `ProjectTile` recipe for a Video Studio project. The gallery wraps it in a `<Link>`. */
export function VideoProjectCard({ project, onRename, onDelete }: VideoProjectCardProps) {
  const status = STATUS_BADGE[project.status];
  const { editing, start, inputProps } = useInlineRename({
    value: project.title,
    onSubmit: (next) => void onRename(next),
  });

  return (
    <Card
      size="sm"
      padding="none"
      aria-label={`Video project ${project.title}`}
      className="group h-full cursor-pointer transition-[transform,box-shadow,background-color] duration-150 ease-[var(--ease-out)] hover:bg-muted hover:-translate-y-px hover:shadow-sm active:scale-[0.99] active:translate-y-0"
    >
      <div
        className={cn(
          "relative w-full overflow-hidden border-b border-foreground/10 bg-muted",
          PROJECT_THUMB_ASPECT_CLASS,
        )}
      >
        <BrandedPreviewPlaceholder seed={project.id} contentKinds={["video"]} />
      </div>
      <div className="flex flex-col gap-1.5 px-3 py-2.5 phone:px-4 phone:py-3">
        {editing ? (
          // The hook's input stops click propagation, so typing never follows the card's link.
          <input
            {...inputProps}
            aria-label={`Rename ${project.title}`}
            className={cn(
              INLINE_RENAME_INPUT_CLASS,
              "w-full text-xs font-medium leading-4! text-foreground phone:text-base phone:leading-6!",
            )}
          />
        ) : (
          <span className="line-clamp-1 text-xs font-medium text-foreground phone:text-base">{project.title}</span>
        )}
        <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground phone:text-sm">
          <Badge variant={status.variant} size="sm" className="shrink-0">
            {status.label}
          </Badge>
          <span className="min-w-0 truncate">{formatPlatformLabel(project)}</span>
          <span className="shrink-0" aria-hidden>
            ·
          </span>
          <span className="shrink-0">{project.aspectRatio}</span>
          <span className="shrink-0" aria-hidden>
            ·
          </span>
          <span className="shrink-0">{formatRelativeDate(project.updatedAt)}</span>
          <div className="-my-1 -mr-1 ml-auto flex items-center phone:-my-2.5 phone:-mr-2.5">
            {/* The kebab stops propagation itself, so opening it never follows the card's link. */}
            <ProjectActionsMenu
              projectName={project.title}
              actionsLabel="Video actions"
              onRename={start}
              onDelete={onDelete}
              deleteDescription="This permanently removes the video project, its node graph, and any generated media."
              className={TOUCH_ACTION_BUTTON_CLASSNAME}
            />
          </div>
        </div>
      </div>
    </Card>
  );
}
