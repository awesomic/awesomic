import type React from "react";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { GalleryAuthor } from "@/api/gallery";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return (
    parts.length
      ? parts
          .slice(0, 2)
          .map((part) => part[0])
          .join("")
      : "?"
  ).toUpperCase();
}

export function ArtifactAuthor({
  author,
  size = "md",
  compact = false,
  linked = true,
  className,
}: {
  author: GalleryAuthor | null | undefined;
  size?: "sm" | "md" | "lg";
  compact?: boolean;
  linked?: boolean;
  className?: string;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  const avatarSize = compact
    ? "size-6 text-xs"
    : size === "lg"
      ? "size-14 text-base"
      : size === "sm"
        ? "size-7 text-xs"
        : "size-8 text-xs";
  if (!author && compact) {
    return (
      <CompactAuthorTooltip label="Private creator">
        <span
          role="img"
          aria-label="Private creator"
          className={cn(
            "flex shrink-0 items-center justify-center rounded-full bg-muted font-semibold text-muted-foreground",
            avatarSize,
            className,
          )}
        >
          ?
        </span>
      </CompactAuthorTooltip>
    );
  }
  if (!author) {
    return (
      <div
        className={cn(
          "flex items-center gap-2 text-muted-foreground",
          compact ? "min-w-0 text-xs" : "min-h-11 text-sm",
          className,
        )}
      >
        <span
          className={cn("flex shrink-0 items-center justify-center rounded-full bg-muted font-semibold", avatarSize)}
        >
          ?
        </span>
        <span>Private creator</span>
      </div>
    );
  }
  const avatar = (
    <>
      {author.avatarUrl && !imageFailed ? (
        <img
          src={author.avatarUrl}
          alt=""
          onError={() => setImageFailed(true)}
          className={cn("shrink-0 rounded-full border border-border object-cover", avatarSize)}
        />
      ) : (
        <span
          aria-hidden="true"
          className={cn(
            "flex shrink-0 items-center justify-center rounded-full border border-border bg-muted font-semibold text-foreground",
            avatarSize,
          )}
        >
          {initials(author.displayName)}
        </span>
      )}
    </>
  );
  const link = linked ? (
    <Link
      to={author.profileUrl}
      aria-label={`View ${author.displayName}'s profile`}
      className={cn(
        "group/author flex min-w-0 items-center gap-2 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        compact ? "shrink-0 rounded-full" : "min-h-11",
        className,
      )}
    >
      {avatar}
      {compact ? null : (
        <span className="min-w-0 leading-tight">
          <span className="block truncate text-sm font-medium text-foreground group-hover/author:underline">
            {author.displayName}
          </span>
          <span className="block truncate text-xs text-muted-foreground">
            {author.handle ? `@${author.handle}` : "View profile"}
          </span>
        </span>
      )}
    </Link>
  ) : compact ? (
    <span
      role="img"
      aria-label={author.displayName}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the avatar is the only way to reach the creator's name tooltip by keyboard
      tabIndex={0}
      className={cn(
        "flex shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
    >
      {avatar}
    </span>
  ) : (
    <div className={cn("flex min-w-0 items-center gap-2", className)}>
      {avatar}
      <span className="min-w-0 truncate text-sm font-medium text-foreground">{author.displayName}</span>
    </div>
  );
  return compact ? <CompactAuthorTooltip label={author.displayName}>{link}</CompactAuthorTooltip> : link;
}

function CompactAuthorTooltip({ label, children }: { label: string; children: React.ReactElement }) {
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>{children}</TooltipTrigger>
        <TooltipContent side="top" sideOffset={4}>
          {label}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
