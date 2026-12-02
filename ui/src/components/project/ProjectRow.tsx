import { Lock, Pin, Users } from "lucide-react";
import { type CSSProperties, useRef } from "react";
import { PinIcon, SquareLock02Icon, UserMultipleIcon } from "@/components/maia/hugeicons";
import {
  Avatar,
  AvatarFallback,
  AvatarGroup,
  AvatarGroupCount,
  AvatarImage,
  Badge,
  ScopedIcon,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { INLINE_RENAME_INPUT_CLASS, useInlineRename } from "@/hooks/use-inline-rename";
import { personLabel } from "@/lib/display-email";
import { selectPrimaryTaskArtifactPreview, type TaskArtifactPreview } from "@/lib/task-artifact-preview";
import { FavoriteStarButton, TOUCH_ACTION_BUTTON_CLASSNAME } from "./FavoriteStarButton";
import { ArtifactPreviewFrame, formatRelativeDate, useResolvedArtifactPreviewUrl } from "./GenerationCard";
import { ProjectActionsMenu } from "./ProjectActionsMenu";
import { ProjectCover } from "./project-cover";

export interface ProjectRowProps {
  name: string;
  slug: string;
  /** One line under the name on desktop; a phone has no room for it. */
  description?: string | null;
  updatedAt?: string | null;
  coverImagePath?: string | null;
  /** The team Inbox: its cover shows an inbox glyph instead of a folder. */
  inbox?: boolean;
  visibility?: "private" | "team";
  collaborators?: Array<{ userId: string; name: string | null; email: string; avatarUrl: string | null }>;
  generationPreviews?: TaskArtifactPreview[];
  highlighted?: boolean;
  favorite?: boolean;
  onToggleFavorite?: () => void;
  onRename?: (next: string) => void;
  onDelete?: () => void | Promise<void>;
  className?: string;
  style?: CSSProperties | undefined;
  onClick?: () => void;
}

function initialsFor(value: string): string {
  const first = value.trim()[0];
  return first ? first.toUpperCase() : "?";
}

export function ProjectRow({
  name,
  slug,
  description,
  updatedAt,
  coverImagePath,
  inbox = false,
  visibility = "team",
  collaborators = [],
  generationPreviews = [],
  highlighted,
  favorite,
  onToggleFavorite,
  onRename,
  onDelete,
  className,
  style,
  onClick,
}: ProjectRowProps) {
  const visibleAvatars = collaborators.slice(0, 3);
  const overflow = Math.max(0, collaborators.length - visibleAvatars.length);
  const primaryPreview = selectPrimaryTaskArtifactPreview(generationPreviews);
  const resolvedPreviewUrl = useResolvedArtifactPreviewUrl(
    primaryPreview?.shouldUseLivePreview ? primaryPreview.url : null,
    primaryPreview?.shouldUseLivePreview ? primaryPreview.agentSessionId : null,
    primaryPreview?.previewVersion,
  );
  const imageUrl = primaryPreview?.thumbnailUrl || primaryPreview?.lastGoodThumbnailUrl;
  const suppressUntil = useRef(0);
  const { editing, start, inputProps } = useInlineRename({
    value: name,
    onSubmit: (next) => onRename?.(next),
  });
  const hasActions = !!(onRename || onDelete);

  const people =
    collaborators.length === 1
      ? collaborators[0]
        ? personLabel(collaborators[0], "1 person")
        : "1 person"
      : `${collaborators.length} people`;
  const avatars =
    visibleAvatars.length > 0 ? (
      <AvatarGroup className="-space-x-1.5">
        {visibleAvatars.map((person) => (
          <Avatar key={person.userId} size="sm" className="size-6 rounded-full phone:size-5">
            {person.avatarUrl && <AvatarImage src={person.avatarUrl} alt="" />}
            <AvatarFallback className="rounded-full text-xs leading-none">
              {initialsFor(personLabel(person, "Teammate"))}
            </AvatarFallback>
          </Avatar>
        ))}
        {overflow > 0 && (
          <AvatarGroupCount className="size-6 rounded-full bg-muted text-xs font-medium leading-none text-muted-foreground phone:size-5">
            +{overflow}
          </AvatarGroupCount>
        )}
      </AvatarGroup>
    ) : null;

  return (
    <TableRow
      onClick={() => {
        if (editing || Date.now() < suppressUntil.current) return;
        onClick?.();
      }}
      style={style}
      aria-label={`Project ${name}, ${visibility === "private" ? "private" : "team"}`}
      data-project-slug={slug}
      data-state={highlighted ? "selected" : undefined}
      className={cn("group cursor-pointer", highlighted && "bg-muted/50", className)}
    >
      <TableCell className="w-auto py-2.5! pl-4! phone:py-3! phone:pl-3!">
        <div className="flex min-w-0 items-center gap-3">
          <span className="relative flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-muted ring-1 ring-foreground/10 phone:size-12">
            {imageUrl ? (
              <img src={imageUrl} alt="" className="size-full object-cover" />
            ) : resolvedPreviewUrl && primaryPreview ? (
              <ArtifactPreviewFrame
                url={resolvedPreviewUrl}
                title={primaryPreview.title}
                scale={0.1}
                width="1000%"
                height="1000%"
              />
            ) : coverImagePath ? (
              <img src={coverImagePath} alt="" className="size-full object-cover" />
            ) : (
              <ProjectCover inbox={inbox} contentKinds={primaryPreview?.previewContentKinds} compact />
            )}
          </span>
          {editing ? (
            <input
              {...inputProps}
              aria-label={`Rename ${name}`}
              className={cn(
                INLINE_RENAME_INPUT_CLASS,
                "min-w-0 flex-1 truncate font-medium text-foreground phone:text-base",
              )}
            />
          ) : (
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="min-w-0 truncate font-medium text-foreground phone:text-base">{name}</span>
                {/* On a phone the pin moves off the row's end; a pinned project keeps the mark by its name. */}
                {favorite && hasActions ? (
                  <ScopedIcon
                    lucide={Pin}
                    hugeicons={PinIcon}
                    className="hidden size-3.5 shrink-0 text-foreground phone:block"
                  />
                ) : null}
              </span>
              {description ? (
                <span className="truncate text-sm text-muted-foreground phone:hidden">{description}</span>
              ) : null}
              {/* A phone drops the Visibility, Members and Updated columns; their values ride under the name. */}
              <span className="hidden min-w-0 items-center gap-1.5 text-sm text-muted-foreground phone:flex">
                <ScopedIcon
                  lucide={visibility === "private" ? Lock : Users}
                  hugeicons={visibility === "private" ? SquareLock02Icon : UserMultipleIcon}
                  className="size-3.5 shrink-0"
                />
                <span className="shrink-0">{visibility === "private" ? "Private" : "Team"}</span>
                {avatars ? (
                  <>
                    <span aria-hidden>·</span>
                    {avatars}
                  </>
                ) : null}
                {updatedAt ? (
                  <>
                    <span aria-hidden>·</span>
                    <span className="truncate">{formatRelativeDate(updatedAt)}</span>
                  </>
                ) : null}
              </span>
            </span>
          )}
        </div>
      </TableCell>
      <TableCell className="hidden w-32 xl:not-phone:table-cell">
        <Badge variant="outline">
          <ScopedIcon
            lucide={visibility === "private" ? Lock : Users}
            hugeicons={visibility === "private" ? SquareLock02Icon : UserMultipleIcon}
          />
          {visibility === "private" ? "Private" : "Team"}
        </Badge>
      </TableCell>
      <TableCell className="hidden w-52 text-muted-foreground lg:not-phone:table-cell">
        {avatars ? (
          <div className="flex min-w-0 items-center gap-2">
            {avatars}
            <span className="truncate">{people}</span>
          </div>
        ) : null}
      </TableCell>
      <TableCell
        className={cn(
          "hidden w-28 text-muted-foreground not-phone:table-cell",
          !onToggleFavorite && !hasActions && "pr-4!",
        )}
      >
        {updatedAt ? formatRelativeDate(updatedAt) : null}
      </TableCell>
      {(onToggleFavorite || hasActions) && (
        <TableCell className="w-20 pr-3! text-right phone:w-12 phone:pr-1! not-phone:pointer-coarse:w-28">
          <div className="flex items-center justify-end gap-0.5">
            {onToggleFavorite && (
              <FavoriteStarButton
                projectName={name}
                favorite={favorite}
                onToggle={onToggleFavorite}
                className={cn(TOUCH_ACTION_BUTTON_CLASSNAME, hasActions && "phone:hidden")}
              />
            )}
            {hasActions ? (
              <ProjectActionsMenu
                projectName={name}
                className={TOUCH_ACTION_BUTTON_CLASSNAME}
                onRename={() => {
                  suppressUntil.current = Date.now() + 300;
                  start();
                }}
                onDelete={() => onDelete?.()}
                onOpenChange={(open) => {
                  if (!open) suppressUntil.current = Date.now() + 300;
                }}
                {...(onToggleFavorite && favorite !== undefined
                  ? { pin: { pinned: favorite, onToggle: onToggleFavorite } }
                  : {})}
              />
            ) : null}
          </div>
        </TableCell>
      )}
    </TableRow>
  );
}

/**
 * Column titles for the list view; a phone shows no header, its values ride under each name. Members joins at
 * `lg` and Visibility at `xl`, so a narrow desktop window (sidebar open) keeps room for the project names.
 */
export function ProjectRowsHeader() {
  return (
    <TableHeader className="hidden not-phone:table-header-group">
      <TableRow className="bg-muted/50 hover:bg-muted/50">
        <TableHead className="h-9 pl-4 text-xs font-medium text-muted-foreground">Name</TableHead>
        <TableHead className="hidden h-9 w-32 text-xs font-medium text-muted-foreground xl:table-cell">
          Visibility
        </TableHead>
        <TableHead className="hidden h-9 w-52 text-xs font-medium text-muted-foreground lg:table-cell">
          Members
        </TableHead>
        <TableHead className="h-9 w-28 text-xs font-medium text-muted-foreground">Updated</TableHead>
        <TableHead className="h-9 w-20 not-phone:pointer-coarse:w-28">
          <span className="sr-only">Actions</span>
        </TableHead>
      </TableRow>
    </TableHeader>
  );
}
