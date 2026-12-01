import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { TrendsCategorySections } from "@/components/gallery/trends-category-sections";
import { Badge } from "@/components/maia/badge";
import { Button } from "@/components/maia/button";
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/maia/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/maia/dropdown-menu";
import {
  Cancel01Icon,
  GridViewIcon,
  InboxIcon,
  LeftToRightListBulletIcon,
  MoreHorizontalIcon,
  Search01Icon,
  SlidersHorizontalIcon,
  Upload04Icon,
} from "@/components/maia/hugeicons";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/maia/input-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/maia/select";
import { Skeleton } from "@/components/maia/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/maia/toggle-group";
import { stashShareReturn } from "@/lib/share-return-intent";
import { resolveTrendModel } from "@/lib/trend-models";
import { ALL_TRENDS_CATEGORY } from "@/lib/trends-discovery";
import { trendsFilterTagOptions } from "@/lib/trends-filter-chips";
import { buildTrendsReturnPath } from "@/lib/trends-return-path";
import {
  DEFAULT_TRENDS_SORT,
  readStoredTrendsSort,
  type TrendsSortOption,
  writeTrendsSort,
} from "@/lib/trends-sort-preference";
import { useTrendsSubmitEnabled } from "@/lib/trends-submit";
import {
  isTrendsSectionsView,
  readTrendsUrlState,
  type TrendsUrlState,
  writeTrendsUrlState,
} from "@/lib/trends-url-state";
import { useAuthStore } from "@/stores/auth-store";
import { TRENDS_PAGE_SIZE, useGalleryStore } from "@/stores/gallery-store";
import { CatalogIcon, TrendCard } from "./explore-trend-card";

/** The signed-in viewer's own Liked list, offered after the trend categories; reserved so no category slug can collide. */
const LIKED = "__liked__";

const SKELETON_KEYS = ["s1", "s2", "s3", "s4", "s5", "s6"] as const;

const SORT_ITEMS: ReadonlyArray<{ value: TrendsSortOption; label: string }> = [
  { value: "newest", label: "Newest" },
  { value: "oldest", label: "Oldest" },
  { value: "curated", label: "Curated" },
];

/** Quiet category chips: muted until chosen, then a primary outline on a light tint. Sizes stay Maia's. */
export const CATEGORY_CHIP =
  "border-foreground/7 text-muted-foreground data-[pressed]:border-primary data-[pressed]:bg-foreground/5 data-[pressed]:text-foreground";

/** History entries (by location key) already shown once in this session; see the remembered sort below. */
const SORT_SETTLED_ENTRIES = new Set<string>();

const GRID_CLASS = "grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3";

function Notice({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      {action ? (
        <CardFooter>
          <Button variant="outline" onClick={action.onClick}>
            {action.label}
          </Button>
        </CardFooter>
      ) : null}
    </Card>
  );
}

/**
 * Made with Awesomic. The URL holds category, search, tag, model, sort, layout and Liked
 * (lib/trends-url-state), so reload, Back and shared links land on the same view: a pick pushes a
 * history entry, while typing and the layout toggle replace the current one. The curated All view is
 * the category blocks; any other view pages the server-filtered list with Load more.
 */
export function ExploreMadeWithAwesomic() {
  const navigate = useNavigate();
  const user = useAuthStore((state) => state.user);
  const viewerId = user?.id ?? null;
  const isAdmin = user?.role === "admin";
  const canSubmit = useTrendsSubmitEnabled();
  const authLoading = useAuthStore((state) => state.isLoading);
  const sections = useGalleryStore((state) => state.sections);
  const sectionsError = useGalleryStore((state) => state.sectionsError);
  const items = useGalleryStore((state) => state.items);
  const loading = useGalleryStore((state) => state.loading);
  const error = useGalleryStore((state) => state.error);
  const loadingMore = useGalleryStore((state) => state.loadingMore);
  const hasMorePublished = useGalleryStore((state) => state.hasMorePublished);
  const liked = useGalleryStore((state) => state.liked);
  const likedError = useGalleryStore((state) => state.likedError);
  const likedLoadingMore = useGalleryStore((state) => state.likedLoadingMore);
  const fetchSections = useGalleryStore((state) => state.fetchSections);
  const fetchPublished = useGalleryStore((state) => state.fetchPublished);
  const fetchLiked = useGalleryStore((state) => state.fetchLiked);
  const loadMorePublished = useGalleryStore((state) => state.loadMorePublished);
  const loadMoreLiked = useGalleryStore((state) => state.loadMoreLiked);

  const [searchParams, setSearchParams] = useSearchParams();
  const urlState = readTrendsUrlState(searchParams);
  const { category, sort, tag, model, liked: likedView } = urlState;
  const query = urlState.q.trim();
  const sectionsView = isTrendsSectionsView(urlState);
  const list = urlState.view === "list";
  const update = useCallback(
    (patch: Partial<TrendsUrlState>, options?: { replace?: boolean }) =>
      setSearchParams((params) => writeTrendsUrlState(params, patch), options),
    [setSearchParams],
  );

  // A remembered sort fills in only the first time a history entry is shown, when its URL names none, and
  // is written back once (replacing the entry). Back and Forward return to an entry already shown, even
  // after this section unmounted, so they land on exactly the view the user left.
  const location = useLocation();
  const [adoptedSort] = useState(() => {
    const seen = SORT_SETTLED_ENTRIES.has(location.key);
    SORT_SETTLED_ENTRIES.add(location.key);
    if (seen || searchParams.has("sort")) return null;
    const stored = readStoredTrendsSort();
    return stored && stored !== DEFAULT_TRENDS_SORT ? stored : null;
  });
  // Every entry shown while the section stays mounted is settled too, so a later remount leaves it as it was.
  useEffect(() => {
    SORT_SETTLED_ENTRIES.add(location.key);
  }, [location.key]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on arrival.
  useEffect(() => {
    if (adoptedSort) update({ sort: adoptedSort }, { replace: true });
  }, []);
  const changeSort = (next: TrendsSortOption) => {
    writeTrendsSort(next);
    update({ sort: next });
  };

  // Typing stays local and reaches the URL (and the server) once it settles.
  const [typed, setTyped] = useState(urlState.q);
  const [typedFor, setTypedFor] = useState(urlState.q);
  if (typedFor !== urlState.q) {
    setTypedFor(urlState.q);
    setTyped(urlState.q);
  }
  useEffect(() => {
    if (typed === urlState.q) return;
    const handle = window.setTimeout(() => update({ q: typed.slice(0, 100) }, { replace: true }), 250);
    return () => window.clearTimeout(handle);
  }, [typed, update, urlState.q]);

  // The blocks feed the curated view and the category chips: load them for the curated view, and once
  // for any other view that has none yet (the store keeps them per viewer).
  const needSections = sectionsView || sections === null;
  useEffect(() => {
    if (authLoading || !needSections) return;
    void fetchSections(viewerId);
  }, [authLoading, fetchSections, needSections, viewerId]);

  const loadList = useCallback(() => {
    void fetchPublished({
      sort,
      limit: TRENDS_PAGE_SIZE,
      ...(category !== ALL_TRENDS_CATEGORY ? { category } : {}),
      ...(query ? { q: query } : {}),
      ...(tag ? { tag } : {}),
      ...(model ? { model } : {}),
    });
  }, [category, fetchPublished, model, query, sort, tag]);
  useEffect(() => {
    if (authLoading || sectionsView || likedView) return;
    loadList();
  }, [authLoading, likedView, loadList, sectionsView]);
  useEffect(() => {
    if (authLoading || !likedView || !viewerId) return;
    void fetchLiked(viewerId);
  }, [authLoading, fetchLiked, likedView, viewerId]);

  const signIn = () => {
    stashShareReturn(buildTrendsReturnPath(searchParams));
    navigate("/login");
  };

  const sectionItems = useMemo(() => (sections ?? []).flatMap((section) => section.items), [sections]);
  const popular = trendsFilterTagOptions(sectionItems, tag);
  const categories = [
    { value: ALL_TRENDS_CATEGORY, label: "All" },
    ...(sections ?? []).map((s) => ({ value: s.slug, label: s.label })),
    ...(user ? [{ value: LIKED, label: "Liked" }] : []),
  ];
  const modelInfo = model ? resolveTrendModel(model) : null;
  const shown = likedView ? (liked?.items ?? []) : items;
  const hasMore = likedView ? Boolean(liked && liked.items.length < liked.total) : hasMorePublished;
  const moreLoading = likedView ? likedLoadingMore : loadingMore;

  const renderGrid = () => (
    <div className={list ? "flex flex-col gap-4" : GRID_CLASS}>
      {shown.map((item) => (
        <TrendCard key={item.id} item={item} list={list} />
      ))}
    </div>
  );
  const renderSkeleton = () => (
    <div className={GRID_CLASS}>
      {SKELETON_KEYS.map((key) => (
        <Skeleton key={key} className="aspect-[4/5] rounded-4xl" />
      ))}
    </div>
  );

  function renderBody() {
    if (sectionsView) {
      return (
        <TrendsCategorySections
          sections={sections}
          error={sectionsError}
          onRetry={() => void fetchSections(viewerId)}
          renderCard={(item) => <TrendCard item={item} list={list} />}
          view={urlState.view}
        />
      );
    }
    if (likedView) {
      if (authLoading) return renderSkeleton();
      if (!user) {
        return (
          <Notice
            title="Sign in to see your liked trends"
            description="Like any trend to keep it here for later."
            action={{ label: "Sign in", onClick: signIn }}
          />
        );
      }
      if (!liked && likedError) {
        return (
          <Notice
            title="Your liked trends didn't load"
            description="Check your connection and try again."
            action={{ label: "Retry", onClick: () => viewerId && void fetchLiked(viewerId) }}
          />
        );
      }
      if (!liked) return renderSkeleton();
      if (shown.length === 0) {
        return <Notice title="No liked trends yet" description="Open any trend and like it to keep it here." />;
      }
      return renderGrid();
    }
    // A failed load keeps the previous query's cards in the store; they are not this view's answer.
    if (error && !loading) {
      return (
        <Notice
          title="Trends didn't load"
          description="Check your connection and try again."
          action={{ label: "Retry", onClick: loadList }}
        />
      );
    }
    if (loading && items.length === 0) return renderSkeleton();
    if (shown.length === 0) {
      return <Notice title="Nothing matches yet" description="Try another category, tag or search." />;
    }
    return renderGrid();
  }

  return (
    <>
      <ToggleGroup
        aria-label="Made with Awesomic categories"
        variant="outline"
        size="sm"
        spacing={1.5}
        value={[likedView ? LIKED : category]}
        onValueChange={(next) => {
          const value = next[0] ? String(next[0]) : null;
          if (!value) return;
          if (value === LIKED) update({ liked: true, category: ALL_TRENDS_CATEGORY, q: "", tag: "", model: "" });
          else update({ category: value, liked: false });
        }}
        data-chip-row=""
        className="w-full pb-1"
      >
        {categories.map((item) => (
          <ToggleGroupItem key={item.value} value={item.value} className={CATEGORY_CHIP}>
            {item.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>

      {likedView ? null : (
        <div className="flex items-center gap-2">
          <InputGroup className="flex-1">
            <InputGroupAddon>
              <CatalogIcon icon={Search01Icon} />
            </InputGroupAddon>
            <InputGroupInput
              type="search"
              aria-label="Search Trends"
              placeholder="Search Trends"
              maxLength={100}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
            />
          </InputGroup>
          <Select
            items={SORT_ITEMS}
            value={sort}
            onValueChange={(next) => next && changeSort(next as TrendsSortOption)}
          >
            <SelectTrigger aria-label="Sort" className="w-32 phone:w-auto">
              <SelectValue />
            </SelectTrigger>
            <SelectContent alignItemWithTrigger={false} className="outline-none">
              {SORT_ITEMS.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <ToggleGroup
            aria-label="Layout"
            variant="outline"
            spacing={0}
            value={[urlState.view]}
            onValueChange={(next) =>
              next[0] && update({ view: next[0] === "list" ? "list" : "grid" }, { replace: true })
            }
            className="phone:hidden"
          >
            <ToggleGroupItem value="grid" aria-label="Grid">
              <CatalogIcon icon={GridViewIcon} />
            </ToggleGroupItem>
            <ToggleGroupItem value="list" aria-label="List">
              <CatalogIcon icon={LeftToRightListBulletIcon} />
            </ToggleGroupItem>
          </ToggleGroup>
          {user ? (
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="outline" size="icon" aria-label="More Trends actions" />}>
                <CatalogIcon icon={MoreHorizontalIcon} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52 outline-none">
                {canSubmit ? (
                  <DropdownMenuItem onClick={() => navigate("/submissions/new")}>
                    <CatalogIcon icon={Upload04Icon} />
                    Submit a project
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem onClick={() => navigate("/submissions")}>
                  <CatalogIcon icon={InboxIcon} />
                  My submissions
                </DropdownMenuItem>
                {isAdmin ? (
                  <DropdownMenuItem onClick={() => navigate("/admin/trends")}>
                    <CatalogIcon icon={SlidersHorizontalIcon} />
                    Manage Trends
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      )}

      {!likedView && (popular.length > 0 || modelInfo) ? (
        <div className="flex min-w-0 items-center gap-3">
          <span className="shrink-0 text-sm font-medium">{popular.length > 0 ? "Popular:" : "Filter:"}</span>
          <div className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto overflow-y-hidden overscroll-x-contain pb-1 [scrollbar-width:none]">
            {modelInfo ? (
              <Badge
                variant="default"
                render={
                  <button
                    type="button"
                    aria-label={`Clear model ${modelInfo.label}`}
                    onClick={() => update({ model: "" })}
                  />
                }
                className="h-7 shrink-0 cursor-pointer gap-1 px-3 text-xs"
              >
                {modelInfo.label}
                <CatalogIcon icon={Cancel01Icon} className="size-3" />
              </Badge>
            ) : null}
            {popular.map((value) => (
              <Badge
                key={value}
                variant={tag === value ? "default" : "outline"}
                render={<button type="button" onClick={() => update({ tag: tag === value ? "" : value })} />}
                className="h-7 shrink-0 cursor-pointer px-3 text-xs"
              >
                #{value}
              </Badge>
            ))}
          </div>
        </div>
      ) : null}

      {renderBody()}

      {hasMore && !sectionsView && shown.length > 0 && !(error && !likedView) ? (
        <Button
          variant="outline"
          className="self-center"
          disabled={moreLoading}
          onClick={() => void (likedView ? loadMoreLiked() : loadMorePublished())}
        >
          {moreLoading ? "Loading…" : "Load more"}
        </Button>
      ) : null}
    </>
  );
}
