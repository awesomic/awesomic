import { Avatar, AvatarFallback, AvatarGroup, AvatarGroupCount, AvatarImage, Card } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { INLINE_RENAME_INPUT_CLASS, useInlineRename } from "@/hooks/use-inline-rename";
import { personLabel } from "@/lib/display-email";
import { selectPrimaryTaskArtifactPreview, type TaskArtifactPreview } from "@/lib/task-artifact-preview";
import { FavoriteStarButton, TOUCH_ACTION_BUTTON_CLASSNAME } from "./FavoriteStarButton";
import { ArtifactPreviewFrame, formatRelativeDate, useResolvedArtifactPreviewUrl } from "./GenerationCard";
import { ProjectActionsMenu } from "./ProjectActionsMenu";
import { ProjectCover } from "./project-cover";
import { PROJECT_THUMB_ASPECT_CLASS } from "./project-thumb-aspect";

export interface ProjectTileProps {
  name: string;
  slug: string;
  coverImagePath?: string | null;
  /** The team Inbox: its cover shows an inbox glyph instead of a folder. */
  inbox?: boolean;
  updatedAt?: string | null;
  visibility?: "private" | "team";
  collaborators?: Array<{ userId: string; name: string | null; email: string; avatarUrl: string | null }>;
  generationPreviews?: TaskArtifactPreview[];
  favorite?: boolean;
  onToggleFavorite?: () => void;
  onRename?: (next: string) => void;
  onDelete?: () => void | Promise<void>;
  className?: string;
}

function initialsFor(value: string): string {
  const first = value.trim()[0];
  return first ? first.toUpperCase() : "?";
}

export function ProjectTile({
  name,
  slug,
  coverImagePath,
  inbox = false,
  updatedAt,
  visibility = "team",
  collaborators = [],
  generationPreviews = [],
  favorite,
  onToggleFavorite,
  onRename,
  onDelete,
  className,
}: ProjectTileProps) {
  const visibleAvatars = collaborators.slice(0, 3);
  const overflow = Math.max(0, collaborators.length - visibleAvatars.length);
  const primaryPreview = selectPrimaryTaskArtifactPreview(generationPreviews);
  const resolvedPreviewUrl = useResolvedArtifactPreviewUrl(
    primaryPreview?.shouldUseLivePreview ? primaryPreview.url : null,
    primaryPreview?.shouldUseLivePreview ? primaryPreview.agentSessionId : null,
    primaryPreview?.previewVersion,
  );
  const imageUrl = primaryPreview?.thumbnailUrl || primaryPreview?.lastGoodThumbnailUrl;
  const { editing, start, inputProps } = useInlineRename({
    value: name,
    onSubmit: (next) => onRename?.(next),
  });

  return (
    <Card
      size="sm"
      padding="none"
      aria-label={`Project ${name}, ${visibility === "private" ? "private" : "team"}`}
      data-project-slug={slug}
      className={cn(
        "group h-full cursor-pointer transition-[transform,box-shadow,background-color] duration-150 ease-[var(--ease-out)]",
        "hover:bg-muted hover:-translate-y-px hover:shadow-sm active:scale-[0.99] active:translate-y-0",
        className,
      )}
    >
      <div
        className={cn(
          "relative w-full overflow-hidden border-b border-foreground/10 bg-muted",
          PROJECT_THUMB_ASPECT_CLASS,
        )}
      >
        {imageUrl ? (
          <img src={imageUrl} alt="" className="size-full object-cover" />
        ) : resolvedPreviewUrl && primaryPreview ? (
          <ArtifactPreviewFrame
            url={resolvedPreviewUrl}
            title={primaryPreview.title}
            scale={0.25}
            width="400%"
            height="400%"
          />
        ) : coverImagePath ? (
          <img src={coverImagePath} alt="" className="size-full object-cover" />
        ) : (
          <ProjectCover inbox={inbox} contentKinds={primaryPreview?.previewContentKinds} />
        )}
      </div>
      {/* A wide phone shell (an iPad mini held upright) sets two tiles in a 576px column, a Pro Max
          held sideways three in a 672px one; there the star and menu move up beside the name, which
          may take a second line, so the owner and date below keep the full width instead of
          truncating to "Olivia O…". */}
      <div className="flex flex-col gap-1.5 px-3 py-2.5 phone:px-4 phone:py-3 phone-wide:relative phone-landscape-wide:relative">
        {editing ? (
          <input
            {...inputProps}
            aria-label={`Rename ${name}`}
            className={cn(
              INLINE_RENAME_INPUT_CLASS,
              "w-full text-xs font-medium leading-4! text-foreground phone:text-base phone:leading-6! phone-wide:pr-22 phone-landscape-wide:pr-22",
            )}
          />
        ) : (
          <span className="line-clamp-1 text-xs font-medium text-foreground phone:text-base phone-wide:line-clamp-2 phone-wide:pr-22 phone-landscape-wide:line-clamp-2 phone-landscape-wide:pr-22">
            {name}
          </span>
        )}
        <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground phone:text-sm">
          {visibleAvatars.length > 0 && (
            <>
              <AvatarGroup className="-space-x-1.5">
                {visibleAvatars.map((person) => (
                  <Avatar key={person.userId} size="sm" className="size-5! rounded-full">
                    {person.avatarUrl && <AvatarImage src={person.avatarUrl} alt="" />}
                    <AvatarFallback className="rounded-full text-[10px] leading-none">
                      {initialsFor(personLabel(person, "Teammate"))}
                    </AvatarFallback>
                  </Avatar>
                ))}
                {overflow > 0 && (
                  <AvatarGroupCount className="size-5 rounded-full bg-muted text-[10px] font-medium leading-none text-muted-foreground">
                    +{overflow}
                  </AvatarGroupCount>
                )}
              </AvatarGroup>
              <span className="truncate">
                {collaborators.length === 1
                  ? collaborators[0]
                    ? personLabel(collaborators[0], "1 person")
                    : "1 person"
                  : `${collaborators.length} people`}
              </span>
              {updatedAt && <span aria-hidden>·</span>}
            </>
          )}
          {updatedAt && <span className="shrink-0">{formatRelativeDate(updatedAt)}</span>}
          {(onToggleFavorite || onRename || onDelete) && (
            <div className="-my-1 -mr-1 ml-auto flex items-center phone:-my-2.5 phone:-mr-2.5 phone:gap-1 not-phone:pointer-coarse:-my-2.5 not-phone:pointer-coarse:-mr-2 phone-wide:absolute phone-wide:top-0.5 phone-wide:right-1.5 phone-wide:m-0 phone-landscape-wide:absolute phone-landscape-wide:top-0.5 phone-landscape-wide:right-1.5 phone-landscape-wide:m-0">
              {onToggleFavorite && (
                <FavoriteStarButton
                  projectName={name}
                  favorite={favorite}
                  onToggle={onToggleFavorite}
                  className={TOUCH_ACTION_BUTTON_CLASSNAME}
                />
              )}
              {(onRename || onDelete) && (
                <ProjectActionsMenu
                  projectName={name}
                  onRename={start}
                  onDelete={() => onDelete?.()}
                  className={TOUCH_ACTION_BUTTON_CLASSNAME}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}
