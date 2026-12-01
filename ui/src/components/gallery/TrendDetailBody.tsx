import { ChevronLeft, ChevronRight, ImageOff, Maximize2, Play, RefreshCw, Repeat2 } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { fetchPublished, type GalleryItem, viewerOwnsTrend } from "@/api/gallery";
import { ReportContentButton } from "@/components/content-reports/ReportContentButton";
import { ArtifactAuthor } from "@/components/gallery/ArtifactAuthor";
import {
  canCopyGalleryItem,
  remixUnavailableReason,
  startTrendRemix,
} from "@/components/gallery/copy-gallery-design-button";
import { SimilarTrendsSection } from "@/components/gallery/similar-trends-section";
import { TrendFilesSection, type TrendFilesState } from "@/components/gallery/TrendFilesSection";
import { TrendLikeButton } from "@/components/gallery/trend-like-button";
import { TrendLivePreview, TrendPrivateBadge } from "@/components/gallery/trend-live-preview";
import { galleryMediaUrl } from "@/components/gallery/use-gallery-video-playback";
import { useTrendDetailItem, useTrendFiles } from "@/components/gallery/use-trend-detail";
import {
  Badge,
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
  Button,
  Card,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Skeleton,
  Tabs,
  TabsList,
  TabsTrigger,
  ToggleGroup,
  ToggleGroupItem,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { submissionStatus } from "@/lib/submission-status";
import { trendFilesCountLabel } from "@/lib/trend-file-tree";
import { resolveTrendModel } from "@/lib/trend-models";
import {
  resolveTrendTemplateMedia,
  TREND_COVER_ASPECT_CLASS,
  trendCaseDescription,
} from "@/lib/trend-submission-media";
import { trendsReturnPathFromState } from "@/lib/trends-return-path";
import { trendsCategoryHref, trendsModelHref, trendsTagHref } from "@/lib/trends-url-state";
import { useAuthStore } from "@/stores/auth-store";
import { useGalleryStore, useTrendCategoryLabel } from "@/stores/gallery-store";

const PAGE_CLASSES =
  "style-mira recents-mobile-gutters h-app-screen overflow-y-auto pt-[calc(var(--app-inset-top)+1rem)] pb-[calc(var(--app-inset-bottom)+7.25rem)] not-phone:px-10 not-phone:pt-3.5 not-phone:pb-[calc(2.5rem)]";
// `clip`, not `hidden`: a hidden overflow makes this element its own scroll container, which pins the
// phone's sticky Remix bar to the end of the content instead of the popup's visible bottom edge.
const EMBEDDED_PAGE_CLASSES = "style-mira w-full min-w-0 max-w-full overflow-x-clip";
// 16:9 at every width, the ratio covers are uploaded at. On a single-column `lg` screen the width, not the
// height, is capped, so the stage stays within 60% of the screen without cropping the cover's top and bottom.
const STAGE_FRAME_CLASSES = `${TREND_COVER_ASPECT_CLASS} w-full min-w-0 max-w-full rounded-xl lg:mx-auto lg:max-w-[calc(60dvh*16/9)] xl:max-w-full`;
const STAGE_CLASSES = `relative overflow-hidden border border-border bg-muted ${STAGE_FRAME_CLASSES}`;
/** A description longer than this gets a "More" toggle instead of pushing Remix below the fold. */
const DESCRIPTION_CLAMP_CHARS = 220;

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/** Cover video, then poster, then a placeholder. Never the trend's own page: that is not public. */
function TrendCover({ item }: { item: GalleryItem }) {
  const { posterUrl, videoUrl } = resolveTrendTemplateMedia(item);
  const reducedMotion = prefersReducedMotion();
  const [videoFailed, setVideoFailed] = useState(false);
  const [posterFailed, setPosterFailed] = useState(false);
  const [playRequested, setPlayRequested] = useState(false);
  const poster = posterUrl && !posterFailed ? galleryMediaUrl(posterUrl) : undefined;
  const canPlay = Boolean(videoUrl) && !videoFailed;
  const playing = canPlay && (!reducedMotion || playRequested);

  if (playing && videoUrl) {
    return (
      <video
        src={galleryMediaUrl(videoUrl)}
        poster={poster}
        aria-label={item.title}
        autoPlay
        muted
        loop
        playsInline
        controls={reducedMotion}
        onError={() => setVideoFailed(true)}
        className="absolute inset-0 h-full w-full object-cover"
        data-trend-cover="video"
      />
    );
  }
  if (poster) {
    return (
      <>
        <img
          src={poster}
          alt={item.title}
          onError={() => setPosterFailed(true)}
          className="absolute inset-0 h-full w-full object-cover"
          data-trend-cover="poster"
        />
        {canPlay ? (
          <Button
            variant="secondary"
            size="sm"
            className="absolute bottom-3 left-3 shadow-sm"
            onClick={() => setPlayRequested(true)}
          >
            <Play className="size-3.5" />
            Play preview
          </Button>
        ) : null}
      </>
    );
  }
  return (
    <div
      className="absolute inset-0 flex items-center justify-center text-muted-foreground"
      data-trend-cover="placeholder"
    >
      <ImageOff className="size-6" aria-hidden="true" />
    </div>
  );
}

/** The stage: cover for everyone; owners and admins can switch to their private live preview. */
function TrendStage({ item, canPreview }: { item: GalleryItem; canPreview: boolean }) {
  const [mode, setMode] = useState<"cover" | "live">("cover");
  const live = canPreview && mode === "live";
  return (
    <div className={STAGE_CLASSES} data-testid="explore-detail-stage" data-stage-mode={live ? "live" : "cover"}>
      {live ? <TrendLivePreview itemId={item.id} title={item.title} /> : <TrendCover item={item} />}
      {canPreview ? (
        <div className="absolute inset-x-3 top-3 z-10 flex flex-wrap items-center gap-2">
          <ToggleGroup
            type="single"
            value={mode}
            onValueChange={(next) => next && setMode(next as "cover" | "live")}
            variant="outline"
            size="sm"
            spacing={0}
            aria-label="Stage view"
            className="bg-background shadow-sm"
          >
            <ToggleGroupItem value="cover">Cover</ToggleGroupItem>
            <ToggleGroupItem value="live" className="border-l-0!">
              Live preview
            </ToggleGroupItem>
          </ToggleGroup>
          {live ? <TrendPrivateBadge /> : null}
        </div>
      ) : null}
    </div>
  );
}

function TrendSubmitter({ item }: { item: GalleryItem }) {
  const awesomic = !item.author && !item.authorPrivate;
  return (
    <div className="grid shrink-0 gap-1 border-t border-border pt-3">
      <span className="text-xs font-medium text-muted-foreground">Made by</span>
      {awesomic ? (
        <span className="text-sm font-medium text-foreground">Awesomic</span>
      ) : (
        // Only a public profile has an author payload, so only it becomes a link.
        <ArtifactAuthor author={item.author} size="sm" linked={Boolean(item.author)} className="min-h-0" />
      )}
    </div>
  );
}

/** Report (plus Block creator in the iOS app) beside the title, in reach on every screen size. */
function TrendReportActions({ item, ownView }: { item: GalleryItem; ownView: boolean }) {
  const navigate = useNavigate();
  const awesomic = !item.author && !item.authorPrivate;
  return (
    <ReportContentButton
      target={{ type: "gallery_item", id: item.id }}
      ownerId={item.author?.id}
      ownView={viewerOwnsTrend(item, ownView)}
      iconOnly
      className="shrink-0"
      // A blocked creator's trend is hidden for this viewer, so the page leaves.
      block={
        awesomic
          ? undefined
          : {
              creatorName: item.author?.displayName ?? null,
              onBlocked: () => navigate("/explore", { replace: true }),
            }
      }
    />
  );
}

function useTrendNeighbours(itemId: string | undefined, enabled: boolean) {
  const catalogIds = useGalleryStore((state) => state.items.map((item) => item.id).join(","));
  const [fallbackIds, setFallbackIds] = useState<string[] | null>(null);
  const fromCatalog = useMemo(() => (catalogIds ? catalogIds.split(",") : []), [catalogIds]);
  const useCatalog = Boolean(itemId && fromCatalog.includes(itemId));

  useEffect(() => {
    if (!enabled || useCatalog || fallbackIds) return;
    let active = true;
    fetchPublished({ limit: 100 })
      .then((result) => {
        if (active) setFallbackIds(result.items.map((item) => item.id));
      })
      .catch(() => {
        if (active) setFallbackIds([]);
      });
    return () => {
      active = false;
    };
  }, [enabled, fallbackIds, useCatalog]);

  const ids = useCatalog ? fromCatalog : (fallbackIds ?? []);
  const index = itemId ? ids.indexOf(itemId) : -1;
  if (!enabled || index < 0) return { previous: null, next: null, available: false };
  return { previous: ids[index - 1] ?? null, next: ids[index + 1] ?? null, available: ids.length > 1 };
}

/** "24 files", "500+ files" when the server capped the list, or null before a non-empty list loads. */
function filesCountLabel(state: TrendFilesState): string | null {
  if (state.status !== "ready" || state.response.files.length === 0) return null;
  return trendFilesCountLabel({ count: state.response.files.length, truncated: state.response.truncated });
}

/** "Copies 24 files into your project; the agent edits them to your prompt." */
function remixHint(state: TrendFilesState): string {
  return `Copies ${filesCountLabel(state) ?? "this project's files"} into your project; the agent edits them to your prompt.`;
}

/** A frozen copy exists to preview: the file list (which reads the same copy) found one. */
function hasReadyCopy(state: TrendFilesState): boolean {
  return state.status === "ready" && (state.response.entryPath !== null || state.response.files.length > 0);
}

/**
 * A clamped description offers "More" only when the clamp actually hides text: a long
 * description can still fit in four lines on a wide tablet, where "More" would do nothing.
 */
function useClampOverflow(enabled: boolean, open: boolean, text: string | null) {
  const ref = useRef<HTMLParagraphElement | null>(null);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    // `text` re-runs this when the description changes under the same element.
    void text;
    const element = ref.current;
    if (!enabled || !element) {
      setOverflows(false);
      return;
    }
    // Opened: keep "Less" so the reader can collapse it again.
    if (open) return;
    const measure = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [enabled, open, text]);
  return { ref, overflows: enabled && (open || overflows) };
}

/** Remix, or the disabled button with the reason. A disabled button gets no pointer events, so the tooltip sits on a wrapper. */
function RemixButton({
  item,
  onRemix,
  label = "Remix",
  className,
}: {
  item: GalleryItem;
  onRemix: () => void;
  label?: string;
  className?: string;
}) {
  if (canCopyGalleryItem(item)) {
    return (
      <Button size="lg" className={className} onClick={onRemix} data-trend-remix>
        <Repeat2 className="size-4" />
        {label}
      </Button>
    );
  }
  const reason = remixUnavailableReason(item);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the focusable wrapper is what lets keyboard users reach the reason */}
        <span tabIndex={0} className={cn("inline-flex", className)}>
          <Button size="lg" variant="secondary" disabled className="w-full" data-trend-remix-disabled>
            <Repeat2 className="size-4" />
            {label}
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent>{reason}</TooltipContent>
    </Tooltip>
  );
}

function DetailSkeleton() {
  return (
    <div className="grid w-full min-w-0 max-w-full grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
      <div className="flex min-w-0 flex-col gap-6">
        <Skeleton className={STAGE_FRAME_CLASSES} />
        <div className="flex flex-col gap-2 rounded-lg border border-border p-4" aria-hidden="true">
          <Skeleton className="h-4 w-28" />
          {["w-2/5", "w-1/2", "w-1/3", "w-3/5", "w-1/4"].map((width) => (
            <Skeleton key={width} className={cn("h-4", width)} />
          ))}
        </div>
      </div>
      <div className="flex w-full min-w-0 max-w-full flex-col gap-3">
        <Skeleton className="h-7 w-3/4" />
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    </div>
  );
}

export function TrendDetailBody({
  itemId: itemIdOverride,
  embedded = false,
}: {
  itemId?: string;
  embedded?: boolean;
} = {}) {
  const categoryLabel = useTrendCategoryLabel();
  const { itemId: routeItemId } = useParams<{ itemId: string }>();
  const itemId = itemIdOverride ?? routeItemId;
  const navigate = useNavigate();
  const location = useLocation();
  const backTo = trendsReturnPathFromState(location.state);
  const catalogHref = embedded ? "/explore?type=made" : backTo;
  const detailBase = embedded ? "/explore/p" : "/trends";
  // Stepping between neighbours keeps the list the visitor came from.
  const openNeighbour = (id: string) => navigate(`${detailBase}/${id}`, { state: location.state });
  const userRole = useAuthStore((state) => state.user?.role);
  const signedIn = useAuthStore((state) => Boolean(state.user));
  const handoff = (location.state as { ownItem?: GalleryItem } | null)?.ownItem;
  const { item, ownerView, status, retry } = useTrendDetailItem(itemId, handoff);
  const neighbours = useTrendNeighbours(itemId, Boolean(item) && !ownerView);
  const filesAccess = !item ? undefined : ownerView ? (userRole === "admin" ? "admin" : "owner") : "public";
  const files = useTrendFiles(item, status === "ready" ? filesAccess : undefined);
  const [tab, setTab] = useState<"overview" | "files">("overview");
  const [descriptionOpen, setDescriptionOpen] = useState(false);
  const description = item ? trendCaseDescription(item) : null;
  const longDescription = Boolean(description && description.length > DESCRIPTION_CLAMP_CHARS);
  const clamp = useClampOverflow(longDescription, descriptionOpen, description);

  useEffect(() => {
    if (!itemId) return;
    setTab("overview");
    setDescriptionOpen(false);
  }, [itemId]);

  useEffect(() => {
    function step(event: KeyboardEvent) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest("input, textarea, select, [contenteditable='true'], [role='dialog']")
      ) {
        return;
      }
      const destination =
        event.key === "ArrowLeft" ? neighbours.previous : event.key === "ArrowRight" ? neighbours.next : null;
      if (destination) navigate(`${detailBase}/${destination}`, { state: location.state });
    }
    window.addEventListener("keydown", step);
    return () => window.removeEventListener("keydown", step);
  }, [detailBase, location.state, navigate, neighbours.next, neighbours.previous]);

  const breadcrumb = (
    <div className="mb-3 flex w-full min-w-0 max-w-full items-center gap-3 overflow-hidden">
      <Breadcrumb className="min-w-0 flex-1">
        <BreadcrumbList className="flex-nowrap">
          <BreadcrumbItem className="shrink-0">
            <BreadcrumbLink asChild>
              <Link to={catalogHref}>{embedded ? "Explore" : "Trends"}</Link>
            </BreadcrumbLink>
          </BreadcrumbItem>
          {item ? (
            <>
              <BreadcrumbSeparator className="shrink-0 phone:hidden" />
              <BreadcrumbItem className="shrink-0 phone:hidden">
                <BreadcrumbLink asChild>
                  <Link
                    to={
                      embedded
                        ? `/explore?type=made&category=${encodeURIComponent(item.category)}`
                        : trendsCategoryHref(item.category)
                    }
                  >
                    {categoryLabel(item.category)}
                  </Link>
                </BreadcrumbLink>
              </BreadcrumbItem>
            </>
          ) : null}
          <BreadcrumbSeparator className="shrink-0" />
          <BreadcrumbItem className="min-w-0">
            <BreadcrumbPage className="truncate">{item?.title ?? "Project"}</BreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>
      {neighbours.available ? (
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="outline"
            size="icon-sm"
            aria-label="Previous project"
            disabled={!neighbours.previous}
            onClick={() => neighbours.previous && openNeighbour(neighbours.previous)}
          >
            <ChevronLeft className="size-4" />
          </Button>
          <Button
            variant="outline"
            size="icon-sm"
            aria-label="Next project"
            disabled={!neighbours.next}
            onClick={() => neighbours.next && openNeighbour(neighbours.next)}
          >
            <ChevronRight className="size-4" />
          </Button>
        </div>
      ) : null}
    </div>
  );

  const pageClasses = embedded ? EMBEDDED_PAGE_CLASSES : PAGE_CLASSES;

  if (status === "loading") {
    return (
      <main className={pageClasses} data-testid="trend-detail-loading">
        {breadcrumb}
        <DetailSkeleton />
      </main>
    );
  }

  if (status === "error") {
    return (
      <main className={pageClasses}>
        {breadcrumb}
        <Empty data-testid="trend-detail-error">
          <EmptyHeader>
            <EmptyTitle>Couldn't load this project</EmptyTitle>
            <EmptyDescription>Check your connection and try again.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" onClick={retry}>
              <RefreshCw className="size-4" />
              Retry
            </Button>
          </EmptyContent>
        </Empty>
      </main>
    );
  }

  if (status === "missing" || !item) {
    return (
      <main className={pageClasses}>
        {breadcrumb}
        <Empty>
          <EmptyHeader>
            <EmptyTitle>This project isn't available</EmptyTitle>
            <EmptyDescription>It may have been removed, or it hasn't been published yet.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </main>
    );
  }

  const reviewStatus = ownerView ? submissionStatus(item) : null;
  const unpublished = Boolean(reviewStatus && !reviewStatus.published);
  // The server decides who may preview (owner or admin); this only decides whether to offer it,
  // and only once the file list shows a ready copy exists to open.
  const canPreview = (viewerOwnsTrend(item, ownerView) || userRole === "admin") && hasReadyCopy(files.state);
  const remix = () => startTrendRemix(item, { navigate, signedIn, description });
  const fileCountLabel = filesCountLabel(files.state);
  const fileCount = files.state.status === "ready" ? files.state.response.files.length : 0;
  const filesTabCount =
    fileCount === 0
      ? ""
      : ` ${fileCount}${files.state.status === "ready" && files.state.response.truncated ? "+" : ""}`;
  const remixLabel = fileCountLabel === null ? "Remix" : `Remix · ${fileCountLabel}`;

  const overview = (
    <div className="flex flex-col gap-5" data-trend-overview>
      {description ? (
        <div className="flex flex-col items-start gap-1">
          <p
            ref={clamp.ref}
            className={cn(
              "min-w-0 whitespace-pre-line break-words text-sm leading-relaxed text-muted-foreground sm:text-base",
              longDescription && !descriptionOpen && "line-clamp-4",
            )}
          >
            {description}
          </p>
          {clamp.overflows ? (
            <Button
              variant="link"
              size="sm"
              className="h-auto px-0!"
              aria-expanded={descriptionOpen}
              onClick={() => setDescriptionOpen((open) => !open)}
            >
              {descriptionOpen ? "Less" : "More"}
            </Button>
          ) : null}
        </div>
      ) : null}

      {item.models?.length ? (
        <div className="flex flex-col gap-2" data-trend-models>
          <p className="text-sm font-medium text-foreground">Built with</p>
          <div className="flex flex-wrap items-center gap-2 [&>*]:h-7 [&>*]:px-2.5 [&>*]:text-sm">
            {item.models.map((id) => {
              const model = resolveTrendModel(id);
              return (
                <Badge key={id} asChild variant="secondary">
                  <Link
                    to={embedded ? `/explore/agents/${encodeURIComponent(id)}` : trendsModelHref(id)}
                    aria-label={`Open ${model.label} details`}
                  >
                    {model.Logo ? <model.Logo className="size-4" /> : null}
                    {model.label}
                  </Link>
                </Badge>
              );
            })}
          </div>
        </div>
      ) : null}

      {item.tags?.length ? (
        <div className="flex flex-wrap items-center gap-2 [&>*]:h-7 [&>*]:px-2.5 [&>*]:text-sm">
          {item.tags.map((tag) => (
            <Badge key={tag} asChild variant="outline">
              <Link
                to={embedded ? `/explore?type=made&tag=${encodeURIComponent(tag)}` : trendsTagHref(tag)}
                aria-label={`Show projects tagged ${tag}`}
              >
                #{tag}
              </Link>
            </Badge>
          ))}
        </div>
      ) : null}
    </div>
  );

  const openPreview = canPreview ? (
    <Button
      variant="outline"
      size="lg"
      className="w-full"
      onClick={() => navigate(`/trends/${encodeURIComponent(item.id)}/preview`)}
      data-trend-open-preview
    >
      <Maximize2 className="size-3.5" />
      Open preview
    </Button>
  ) : null;

  const panel = (
    // On a phone the panel reads as the page itself (iOS large title), not as a card inside a card.
    <Card
      className="flex w-full min-w-0 max-w-full flex-col gap-5 overflow-hidden px-5 phone:gap-4! phone:bg-transparent! phone:px-0! phone:py-0! phone:ring-0!"
      data-trend-panel
    >
      <div className="flex flex-col gap-2">
        <div className="flex min-w-0 items-start gap-2">
          <h1 className="min-w-0 flex-1 break-words font-heading text-xl font-semibold leading-tight text-foreground sm:text-2xl">
            {item.title}
          </h1>
          <TrendReportActions item={item} ownView={ownerView} />
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
          {item.author ? <ArtifactAuthor author={item.author} size="sm" className="min-h-0" /> : null}
          {item.author ? <span aria-hidden="true">·</span> : null}
          <Link
            to={
              embedded
                ? `/explore?type=made&category=${encodeURIComponent(item.category)}`
                : trendsCategoryHref(item.category)
            }
            className="hover:text-foreground hover:underline"
          >
            {categoryLabel(item.category)}
          </Link>
          {reviewStatus ? (
            <Badge variant={reviewStatus.variant} size="sm">
              {reviewStatus.label}
            </Badge>
          ) : null}
        </div>
      </div>

      {/* Phone only: the overview and the file list share the space under the title. */}
      <Tabs value={tab} onValueChange={(next) => setTab(next as "overview" | "files")} className="not-phone:hidden">
        {/* Same inset segmented style as the Explore app detail tabs (AppDetailBody), not edge-to-edge. */}
        <TabsList className="w-full" aria-label="Project sections" data-trend-categories>
          <TabsTrigger value="overview" className="flex-1">
            Overview
          </TabsTrigger>
          <TabsTrigger value="files" className="flex-1">
            Files{filesTabCount}
          </TabsTrigger>
        </TabsList>
      </Tabs>

      <div className={cn(tab === "files" && "phone:hidden")}>{overview}</div>

      {/* Desktop and tablet: the primary action lives in the panel; phones get the sticky bar. */}
      <div className="flex flex-col gap-3 phone:hidden" data-trend-actions>
        {unpublished ? null : (
          <div className="flex flex-col gap-2">
            {/* Like sits beside Remix, as in the phone's sticky bar. */}
            <div className="flex items-center gap-2" data-trend-social>
              <RemixButton item={item} onRemix={remix} className="min-w-0 flex-1" />
              <TrendLikeButton
                itemId={item.id}
                liked={item.likedByMe ?? false}
                variant="outline"
                size="icon-lg"
                className="shrink-0 px-0 [&_svg]:size-5"
              />
            </div>
            {canCopyGalleryItem(item) ? (
              <p className="text-xs leading-relaxed text-muted-foreground">{remixHint(files.state)}</p>
            ) : null}
          </div>
        )}
        {openPreview}
      </div>

      <div className="phone:hidden">
        <TrendSubmitter item={item} />
      </div>
    </Card>
  );

  return (
    <main data-testid="trend-detail-body" className={cn(pageClasses, "flex flex-col")}>
      {breadcrumb}
      <div
        data-testid="trend-detail-grid"
        className="grid w-full min-w-0 max-w-full grid-cols-1 gap-4 sm:gap-6 xl:grid-cols-[minmax(0,1fr)_24rem] xl:gap-8"
      >
        <div className="w-full min-w-0 max-w-full xl:col-start-1 xl:row-start-1">
          <TrendStage key={item.id} item={item} canPreview={canPreview} />
        </div>

        <aside className="flex w-full min-w-0 max-w-full flex-col gap-4 xl:col-start-2 xl:row-span-2 xl:row-start-1">
          {panel}
        </aside>

        <div
          className={cn(
            "w-full min-w-0 max-w-full xl:col-start-1 xl:row-start-2",
            tab === "overview" && "phone:hidden",
          )}
        >
          <TrendFilesSection state={files.state} onRetry={files.retry} />
        </div>
      </div>

      {unpublished ? null : <SimilarTrendsSection key={item.id} itemId={item.id} />}

      <div className="mt-4 not-phone:hidden">
        <TrendSubmitter item={item} />
        {openPreview ? <div className="mt-3">{openPreview}</div> : null}
      </div>

      {unpublished ? null : (
        <div
          className={cn(
            "sticky bottom-0 z-20 mt-4 not-phone:hidden",
            // In the Explore popup the scroll area keeps a bottom padding (--explore-detail-scroll-pb, owned by
            // ExploreDetailDialog). Offsetting both the sticky edge and the margin by that padding seats the bar on
            // "Back to Explore" while scrolling and at the end alike; the solid strip hides the content underneath.
            embedded &&
              "-mb-(--explore-detail-scroll-pb) bottom-[calc(-1*var(--explore-detail-scroll-pb))] bg-background pt-2 pb-3",
          )}
          data-trend-sticky-bar
        >
          <div className="flex items-center gap-2 rounded-xl border border-border bg-background px-3 py-2 shadow-lg">
            {/* Same order as the desktop panel: Remix, then the like toggle. */}
            <RemixButton item={item} onRemix={remix} label={remixLabel} className="min-w-0 flex-1" />
            <TrendLikeButton
              itemId={item.id}
              liked={item.likedByMe ?? false}
              variant="outline"
              size="icon-lg"
              className="shrink-0 px-0 [&_svg]:size-5"
            />
          </div>
        </div>
      )}
    </main>
  );
}
