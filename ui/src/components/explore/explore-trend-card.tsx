import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import { useId, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { type GalleryItem, viewerOwnsTrend } from "@/api/gallery";
import { ReportContentDialog } from "@/components/content-reports/ReportContentButton";
import {
  canCopyGalleryItem,
  remixUnavailableReason,
  startTrendRemix,
  trendRemixAttachment,
} from "@/components/gallery/copy-gallery-design-button";
import { useTrendLikeToggle } from "@/components/gallery/trend-like-button";
import { galleryMediaUrl } from "@/components/gallery/use-gallery-video-playback";
import { Badge } from "@/components/maia/badge";
import { Button } from "@/components/maia/button";
import { Card, CardAction, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/maia/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/maia/dropdown-menu";
import {
  ArrowUpRight01Icon,
  Copy01Icon,
  FavouriteIcon,
  Flag01Icon,
  Link01Icon,
  MoreHorizontalIcon,
} from "@/components/maia/hugeicons";
import { cn } from "@/components/ui/cn";
import { copyText } from "@/lib/clipboard";
import { queueExploreAttachment } from "@/lib/explore-cards";
import { dispatchNewTaskPromptFocus } from "@/lib/new-task-prompt-events";
import { trendDescriptionSnippet } from "@/lib/trend-description-snippet";
import { resolveTrendTemplateMedia, TREND_COVER_ASPECT_CLASS } from "@/lib/trend-submission-media";
import { useAuthStore } from "@/stores/auth-store";
import { useTrendCategoryLabel } from "@/stores/gallery-store";

export function CatalogIcon({ icon, className }: { icon: IconSvgElement; className?: string }) {
  return <HugeiconsIcon icon={icon} strokeWidth={2} className={className} />;
}

/** The live like toggle (useTrendLikeToggle) in Maia's outline icon button. */
function TrendCardLike({ item }: { item: GalleryItem }) {
  const { liked, toggle } = useTrendLikeToggle(item.id, item.likedByMe ?? false);
  return (
    <Button variant="outline" size="icon" aria-label={`Like ${item.title}`} aria-pressed={liked} onClick={toggle}>
      <CatalogIcon icon={FavouriteIcon} className={cn(liked && "fill-current text-destructive")} />
    </Button>
  );
}

/** Open, Copy link and Report, where Report is the app's own report sheet and hides on the viewer's own work. */
function TrendCardMenu({ item, href }: { item: GalleryItem; href: string }) {
  const navigate = useNavigate();
  const viewerId = useAuthStore((state) => state.user?.id ?? null);
  const [reportOpen, setReportOpen] = useState(false);
  const canReport = Boolean(viewerId) && !viewerOwnsTrend(item, false) && item.author?.id !== viewerId;
  const copyLink = async () => {
    const outcome = await copyText(new URL(href, window.location.origin).toString());
    if (outcome === "copied") toast.success("Link copied");
    else toast.error("Couldn't copy the link");
  };
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`More for ${item.title}`} />}>
          <CatalogIcon icon={MoreHorizontalIcon} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem onClick={() => navigate(href)}>
            <CatalogIcon icon={ArrowUpRight01Icon} />
            Open
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => void copyLink()}>
            <CatalogIcon icon={Link01Icon} />
            Copy link
          </DropdownMenuItem>
          {canReport ? (
            <DropdownMenuItem onClick={() => setReportOpen(true)}>
              <CatalogIcon icon={Flag01Icon} />
              Report
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {canReport ? (
        <ReportContentDialog
          target={{ type: "gallery_item", id: item.id }}
          open={reportOpen}
          onOpenChange={setReportOpen}
        />
      ) : null}
    </>
  );
}

/**
 * Remix puts the trend into the composer above and focuses it, leaving the catalog where it is; a
 * signed-out visitor signs up first and resumes from the stashed intent (`startTrendRemix`). When the
 * server says the trend can't be remixed, the button is off and says why — on hover through its
 * wrapper (a disabled button takes no pointer events) and to screen readers through its description.
 */
function TrendCardRemix({ item }: { item: GalleryItem }) {
  const navigate = useNavigate();
  const signedIn = useAuthStore((state) => Boolean(state.user));
  const reasonId = useId();
  const reason = canCopyGalleryItem(item) ? null : remixUnavailableReason(item);
  const remix = () => {
    if (!signedIn) {
      startTrendRemix(item, { navigate, signedIn });
      return;
    }
    queueExploreAttachment(trendRemixAttachment(item));
    dispatchNewTaskPromptFocus();
  };
  return (
    <span className="flex min-w-0 flex-1" title={reason ?? undefined}>
      <Button
        variant="secondary"
        className="flex-1"
        disabled={reason !== null}
        aria-describedby={reason ? reasonId : undefined}
        onClick={remix}
      >
        <CatalogIcon icon={Copy01Icon} />
        Remix
      </Button>
      {reason ? (
        <span id={reasonId} className="sr-only">
          {reason}
        </span>
      ) : null}
    </span>
  );
}

export function TrendCard({ item, list }: { item: GalleryItem; list: boolean }) {
  const categoryLabel = useTrendCategoryLabel();
  const { posterUrl } = resolveTrendTemplateMedia(item);
  const [broken, setBroken] = useState(false);
  const href = `/explore/p/${encodeURIComponent(item.id)}`;
  const description = trendDescriptionSnippet(item);
  const cover = (
    <div
      className={cn(
        "relative w-full overflow-hidden bg-muted",
        TREND_COVER_ASPECT_CLASS,
        list && "w-56 shrink-0 rounded-3xl",
      )}
    >
      {posterUrl && !broken ? (
        <img
          src={galleryMediaUrl(posterUrl)}
          alt=""
          loading="lazy"
          onError={() => setBroken(true)}
          className="size-full object-cover"
        />
      ) : null}
      <Link to={href} aria-label={item.title} tabIndex={-1} className="absolute inset-0" />
      {/* Background and text both follow the theme, so the label stays readable over a light or dark cover. */}
      <Badge className="pointer-events-none absolute top-3 left-3 h-6 border-border/60 bg-background/65 px-2.5 text-foreground shadow-sm ring-1 ring-foreground/5 backdrop-blur-xl backdrop-saturate-150">
        {categoryLabel(item.category)}
      </Badge>
    </div>
  );
  return (
    <Card
      size="sm"
      className={cn("h-full pt-0", list && "flex-row items-center gap-4 p-3 phone:flex-col phone:items-stretch")}
    >
      {cover}
      <div className={cn("flex flex-1 flex-col gap-(--card-spacing)", list && "gap-3")}>
        <CardHeader className={cn(list && "px-0")}>
          <CardTitle className="line-clamp-1">
            <Link to={href} className="hover:underline">
              {item.title}
            </Link>
          </CardTitle>
          <CardAction>
            <TrendCardMenu item={item} href={href} />
          </CardAction>
          {description ? <CardDescription className="line-clamp-2">{description}</CardDescription> : null}
        </CardHeader>
        <CardFooter className={cn("mt-auto gap-2", list && "px-0")}>
          <TrendCardRemix item={item} />
          <TrendCardLike item={item} />
        </CardFooter>
      </div>
    </Card>
  );
}
