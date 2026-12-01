import { cva } from "class-variance-authority";
import { Copy, Play } from "lucide-react";
import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import type { GalleryItem } from "@/api/gallery";
import { Badge, Button, Card } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { TABLET_TOUCH_BUTTON } from "@/lib/tablet-touch";
import { trendDescriptionSnippet } from "@/lib/trend-description-snippet";
import { resolveTrendTemplateMedia, TREND_COVER_ASPECT_CLASS } from "@/lib/trend-submission-media";
import { trendsCategoryHref, trendsTagHref } from "@/lib/trends-url-state";
import { useTrendCategoryLabel } from "@/stores/gallery-store";
import { ArtifactAuthor } from "./ArtifactAuthor";
import { COPY_TREND_PROMPT_LABEL, CopyGalleryDesignButton, canCopyGalleryItem } from "./copy-gallery-design-button";
import { TrendModelBadges } from "./trend-model-badges";
import { galleryMediaUrl, galleryPosterImageProps, useGalleryVideoPlayback } from "./use-gallery-video-playback";

/** `grid`: media on top. `list`: a horizontal row, media left (40%), text right. */
type GalleryCardVariant = "grid" | "list";

const cardVariants = cva(
  "group flex h-full overflow-hidden gallery-card-intrinsic transition-[transform,box-shadow,background-color] duration-150 ease-[var(--ease-out)] hover:-translate-y-px hover:bg-muted hover:shadow-sm active:translate-y-0 active:scale-[0.99] motion-reduce:transition-none",
  {
    variants: {
      variant: {
        grid: "flex-col",
        list: "flex-row",
      },
    },
    defaultVariants: { variant: "grid" },
  },
);

const previewVariants = cva("relative overflow-hidden border-foreground/10 bg-muted", {
  variants: {
    variant: {
      grid: `${TREND_COVER_ASPECT_CLASS} w-full border-b`,
      // Horizontal at every width: a small thumb on phones, 40% of the row from `sm` up.
      list: `${TREND_COVER_ASPECT_CLASS} w-28 shrink-0 self-start border-r sm:w-2/5`,
    },
  },
  defaultVariants: { variant: "grid" },
});

const bodyVariants = cva("flex min-w-0 flex-1 flex-col", {
  variants: {
    variant: {
      grid: "gap-2 px-4 py-3",
      list: "gap-2.5 px-3 py-2.5 sm:px-5 sm:py-4",
    },
  },
  defaultVariants: { variant: "grid" },
});
const titleVariants = cva(
  "min-w-0 font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
  {
    variants: { variant: { grid: "line-clamp-1 text-xs", list: "line-clamp-2 text-sm" } },
    defaultVariants: { variant: "grid" },
  },
);

interface GalleryCardProps {
  item: GalleryItem;
  onCopy?: (() => void) | undefined;
  /**
   * When set, the preview + title render as a crawlable `<a href>` (SEO) instead
   * of the JS `window.open` click. Used by the public profile showcase so search
   * engines can index a user's work. Trends omits it and keeps the new-tab open.
   */
  href?: string | undefined;
  /** First-row card: its poster is the likely LCP image, so it loads eagerly at high priority. */
  priority?: boolean | undefined;
  variant?: GalleryCardVariant | undefined;
  titleClassName?: string | undefined;
  tagSize?: "sm" | "md" | undefined;
  tagsClassName?: string | undefined;
  descriptionClassName?: string | undefined;
  bodyClassName?: string | undefined;
  headingClassName?: string | undefined;
}

export function GalleryCard({
  item,
  onCopy,
  href,
  priority = false,
  variant = "grid",
  titleClassName,
  tagSize = "sm",
  tagsClassName,
  descriptionClassName,
  bodyClassName,
  headingClassName,
}: GalleryCardProps) {
  const categoryLabel = useTrendCategoryLabel();
  const location = useLocation();
  // The detail page's breadcrumb returns to this exact list (filters included).
  const linkState = { from: `${location.pathname}${location.search}`, ...(href ? { ownItem: item } : {}) };
  const [brokenPosterUrl, setBrokenPosterUrl] = useState<string | null>(null);
  const { posterUrl, videoUrl } = resolveTrendTemplateMedia(item);
  const showThumb = posterUrl && posterUrl !== brokenPosterUrl;
  const canCopy = canCopyGalleryItem(item);
  const hasPreview = !!(item.directMediaUrl || item.coverPosterUrl || item.remixable);
  const playback = useGalleryVideoPlayback(item.id, videoUrl);
  const description = trendDescriptionSnippet(item);
  const posterSrc = showThumb ? galleryMediaUrl(posterUrl) : undefined;

  const showcaseHref = href ?? `/trends/${item.id}`;

  const previewInner = (
    <>
      {showThumb ? (
        <img
          {...galleryPosterImageProps(priority)}
          src={posterSrc}
          alt={item.title}
          onError={() => setBrokenPosterUrl(posterUrl)}
          className={cn(
            "h-full w-full object-cover",
            "transition-transform duration-[400ms] ease-[var(--ease-out)] group-hover:scale-105 motion-reduce:transition-none",
          )}
        />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
          {hasPreview ? "View page" : "No preview"}
        </div>
      )}

      {videoUrl ? (
        <video
          ref={playback.videoRef}
          muted
          loop
          playsInline
          preload="none"
          poster={posterSrc}
          onCanPlay={playback.onCanPlay}
          onPlaying={playback.onPlaying}
          onError={playback.onError}
          className={cn(
            "pointer-events-none absolute inset-0 h-full w-full object-cover opacity-0 transition-transform duration-[400ms] ease-[var(--ease-out)] group-hover:scale-105 motion-reduce:transition-none",
            playback.videoPlaying && "opacity-100",
          )}
        />
      ) : null}

      {playback.showPlayPreview ? (
        <div className="absolute inset-x-2 bottom-2 z-20 flex items-start">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className={cn("gap-1.5 bg-background/90", TABLET_TOUCH_BUTTON)}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              playback.playExplicitly();
            }}
          >
            <Play className="size-3.5" />
            Play preview
          </Button>
        </div>
      ) : null}
    </>
  );

  return (
    <Card size="sm" padding="none" className={cardVariants({ variant })} data-gallery-card-variant={variant}>
      <div ref={playback.containerRef} className={previewVariants({ variant })}>
        {previewInner}
        <Link
          to={showcaseHref}
          state={linkState}
          className="absolute inset-0 z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="sr-only">Open {item.title}</span>
        </Link>
      </div>

      <div className={cn(bodyVariants({ variant }), bodyClassName)}>
        <div className="flex items-start gap-2">
          <div className={cn("flex min-w-0 flex-1 flex-col items-start gap-1.5", headingClassName)}>
            <Link to={showcaseHref} state={linkState} className={cn(titleVariants({ variant }), titleClassName)}>
              {item.title}
            </Link>
            <div className={cn("flex min-w-0 flex-wrap items-center gap-1", tagsClassName)}>
              <Badge asChild variant="neutral" size={tagSize}>
                <Link to={trendsCategoryHref(item.category)}>{categoryLabel(item.category)}</Link>
              </Badge>
              {item.tags?.slice(0, 3).map((tag) => (
                <Badge key={tag} asChild variant="outline" size={tagSize}>
                  <Link to={trendsTagHref(tag)} aria-label={`Show Trends tagged ${tag}`}>
                    #{tag}
                  </Link>
                </Badge>
              ))}
            </div>
          </div>
          <ArtifactAuthor author={item.author} compact linked={!item.authorPrivate} />
        </div>

        {description ? (
          <p className={cn("line-clamp-2 text-xs text-muted-foreground", descriptionClassName)}>{description}</p>
        ) : null}

        {item.models?.length ? (
          <div className="mt-auto flex flex-wrap items-center gap-1">
            <TrendModelBadges models={item.models} />
          </div>
        ) : null}

        <div className={cn("flex items-center gap-1.5", !item.models?.length && "mt-auto")}>
          {canCopy ? (
            <CopyGalleryDesignButton
              item={item}
              variant="outline"
              className="min-w-0 flex-1 shrink not-phone:pointer-coarse:h-10!"
              {...(onCopy ? { onCopy } : {})}
            />
          ) : (
            <Button
              variant="secondary"
              disabled
              className="min-w-0 flex-1 shrink not-phone:pointer-coarse:h-10!"
              title="This project can't be remixed yet"
            >
              <Copy className="size-3.5" />
              {COPY_TREND_PROMPT_LABEL}
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}
