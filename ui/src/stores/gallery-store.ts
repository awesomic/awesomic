import { useCallback } from "react";
import { create } from "zustand";
import type {
  GalleryCategoryOption,
  GalleryItem,
  GalleryListFilter,
  TrendLikeState,
  TrendSection,
} from "../api/gallery";
import * as galleryApi from "../api/gallery";
import { trendCategoryLabel } from "../lib/trends-discovery";
import type { TrendsSortOption } from "../lib/trends-sort-preference";

/**
 * Public-list page size for Made with Awesomic on Explore. Passed explicitly by
 * the catalog as the `/trends?limit=` param and the offset stride for Load more.
 * A multiple of the 1/2/3-column grid so the first paint fills whole
 * rows; the server caps at 100. Other single-fetch consumers of the store
 * (embed, template discovery) omit `limit` and keep the server default.
 */
export const TRENDS_PAGE_SIZE = 48;

/** Cards per category block: two full rows of the 3-column desktop grid. */
export const TRENDS_SECTION_SIZE = 6;

const NO_SECTIONS: readonly TrendSection[] = [];

type PublishedQuery = GalleryListFilter & { sort?: TrendsSortOption; limit?: number };

interface GalleryStore {
  items: GalleryItem[];
  categoryOptions: GalleryCategoryOption[];
  loading: boolean;
  /** Appending a further page via infinite scroll (distinct from the initial `loading`). */
  loadingMore: boolean;
  error: string | null;
  /** Total published items on the server for the current query. */
  total: number;
  /**
   * Server rows already requested for the current query — the next OFFSET. It
   * advances by each response's length, NOT by `items.length`, so dedup (a
   * concurrent insert shifting the window) can never stall progress or loop the
   * same offset. Whether more remain is tracked in `hasMorePublished`.
   */
  publishedOffset: number;
  /** Whether the server has more rows past `publishedOffset` for the current query. */
  hasMorePublished: boolean;
  /** Query the current published list was fetched with, so `loadMorePublished` can page it. */
  publishedQuery: PublishedQuery | null;
  /**
   * Monotonic id bumped on every `fetchPublished` (sort/category change). Both
   * `fetchPublished` and `loadMorePublished` capture it and drop their result
   * if it changed while awaiting, so a slow stale response can never overwrite
   * a newer selection or append a different ordering.
   */
  publishedRequestId: number;
  /**
   * Category blocks for the All view, cached across visits and tab switches.
   * `null` until the first answer for `sectionsViewerId`; a cached value keeps
   * rendering while a background refresh runs (stale-while-revalidate).
   */
  sections: TrendSection[] | null;
  /** Whose `likedByMe` the cached sections carry (`null` = signed out). */
  sectionsViewerId: string | null;
  sectionsError: string | null;
  sectionsRequestId: number;
  /** The signed-in viewer's own Liked list; `null` until loaded for `likedViewerId`. */
  liked: { items: GalleryItem[]; total: number } | null;
  likedViewerId: string | null;
  likedError: string | null;
  likedRequestId: number;
  likedLoadingMore: boolean;
  /**
   * Bumped by `forgetPublicLists`. A mounted view holding its own copy of
   * public work (Explore Featured) refetches when it changes.
   */
  publicListsEpoch: number;

  fetchPublished(params?: PublishedQuery): Promise<void>;
  /** Load the category blocks for `viewerId`, keeping cached blocks on screen while refreshing. */
  fetchSections(viewerId: string | null): Promise<void>;
  /** Load the first page of `viewerId`'s liked trends, keeping a cached list on screen while refreshing. */
  fetchLiked(viewerId: string): Promise<void>;
  loadMoreLiked(): Promise<void>;
  loadMorePublished(): Promise<void>;
  /**
   * Adopt the server's answer to a like toggle in every cached list (published
   * items, category blocks, the Liked list), so any view returned to shows it
   * without a refetch. An unlike drops the card from the Liked list; a like
   * puts a card already known from another list at its top.
   */
  applyTrendLike(itemId: string, like: TrendLikeState): void;
  /**
   * Forget every cached public list (after a block, which changes what this
   * viewer may see). Bumping the request ids drops any answer still in flight,
   * so the next visit refetches from the first page.
   */
  forgetPublicLists(): void;
}

function withLike(item: GalleryItem, like: TrendLikeState): GalleryItem {
  return { ...item, likedByMe: like.liked };
}

function patchLikedList(
  liked: GalleryStore["liked"],
  itemId: string,
  like: TrendLikeState,
  known: GalleryItem | undefined,
): GalleryStore["liked"] {
  if (!liked) return liked;
  const listed = liked.items.some((item) => item.id === itemId);
  if (!like.liked) {
    if (!listed) return liked;
    return { items: liked.items.filter((item) => item.id !== itemId), total: Math.max(0, liked.total - 1) };
  }
  if (listed) return { ...liked, items: liked.items.map((item) => (item.id === itemId ? withLike(item, like) : item)) };
  // The newest like heads the list; a card no cached list knows waits for the next Liked refresh.
  return known ? { items: [withLike(known, like), ...liked.items], total: liked.total + 1 } : liked;
}

export const useGalleryStore = create<GalleryStore>()((set, get) => ({
  items: [],
  categoryOptions: [],
  loading: false,
  loadingMore: false,
  error: null,
  total: 0,
  publishedOffset: 0,
  hasMorePublished: false,
  publishedQuery: null,
  publishedRequestId: 0,
  sections: null,
  sectionsViewerId: null,
  sectionsError: null,
  sectionsRequestId: 0,
  liked: null,
  likedViewerId: null,
  likedError: null,
  likedRequestId: 0,
  likedLoadingMore: false,
  publicListsEpoch: 0,

  fetchSections: async (viewerId) => {
    const requestId = get().sectionsRequestId + 1;
    // Another viewer's blocks carry their likes; never show them to this one.
    const sameViewer = get().sectionsViewerId === viewerId;
    set({
      sectionsRequestId: requestId,
      sectionsError: null,
      ...(sameViewer ? {} : { sections: null, sectionsViewerId: viewerId }),
    });
    try {
      const { sections } = await galleryApi.fetchTrendSections({ per: TRENDS_SECTION_SIZE });
      if (get().sectionsRequestId !== requestId) return;
      set({ sections, sectionsViewerId: viewerId });
    } catch (err) {
      if (get().sectionsRequestId !== requestId) return;
      // A failed background refresh keeps the cached blocks; only a first load shows the error.
      if (get().sections === null) {
        set({ sectionsError: err instanceof Error ? err.message : "Failed to load trends" });
      }
    }
  },

  fetchLiked: async (viewerId) => {
    const requestId = get().likedRequestId + 1;
    const sameViewer = get().likedViewerId === viewerId;
    set({
      likedRequestId: requestId,
      likedError: null,
      likedLoadingMore: false,
      ...(sameViewer ? {} : { liked: null, likedViewerId: viewerId }),
    });
    try {
      const page = await galleryApi.fetchLikedTrends({ offset: 0, limit: TRENDS_PAGE_SIZE });
      if (get().likedRequestId !== requestId) return;
      set({ liked: page, likedViewerId: viewerId });
    } catch (err) {
      if (get().likedRequestId !== requestId) return;
      if (get().liked === null) {
        set({ likedError: err instanceof Error ? err.message : "Failed to load liked trends" });
      }
    }
  },

  loadMoreLiked: async () => {
    const { liked, likedLoadingMore, likedRequestId } = get();
    if (!liked || likedLoadingMore || liked.items.length >= liked.total) return;
    set({ likedLoadingMore: true });
    try {
      const page = await galleryApi.fetchLikedTrends({ offset: liked.items.length, limit: TRENDS_PAGE_SIZE });
      if (get().likedRequestId !== likedRequestId) return;
      set((state) => {
        const current = state.liked?.items ?? [];
        const seen = new Set(current.map((item) => item.id));
        const fresh = page.items.filter((item) => !seen.has(item.id));
        // An all-duplicate page (likes shifting under us) ends paging instead of looping.
        const total = fresh.length === 0 ? current.length : page.total;
        return { liked: { items: [...current, ...fresh], total }, likedLoadingMore: false };
      });
    } catch {
      if (get().likedRequestId === likedRequestId) set({ likedLoadingMore: false });
    }
  },

  fetchPublished: async (params) => {
    const requestId = get().publishedRequestId + 1;
    set({
      loading: true,
      loadingMore: false,
      error: null,
      publishedQuery: params ?? null,
      publishedRequestId: requestId,
    });
    try {
      // Only the paginated Trends page passes `limit`; other consumers omit it
      // and keep the server default, so this shared action never shrinks their
      // single-fetch result.
      const data = await galleryApi.fetchPublished({ ...params, offset: 0 });
      if (get().publishedRequestId !== requestId) return; // superseded by a newer selection
      set((state) => ({
        items: data.items,
        categoryOptions: data.categoryOptions ?? state.categoryOptions,
        total: data.total,
        publishedOffset: data.items.length,
        hasMorePublished: data.items.length > 0 && data.items.length < data.total,
        loading: false,
      }));
    } catch (err) {
      if (get().publishedRequestId !== requestId) return;
      set({
        error: err instanceof Error ? err.message : "Failed to fetch gallery",
        loading: false,
      });
    }
  },

  loadMorePublished: async () => {
    const { loading, loadingMore, hasMorePublished, publishedOffset, publishedQuery, publishedRequestId } = get();
    if (loading || loadingMore || !hasMorePublished) return;
    const requestId = publishedRequestId;
    const offset = publishedOffset;
    set({ loadingMore: true });
    try {
      const data = await galleryApi.fetchPublished({
        ...publishedQuery,
        offset,
        limit: publishedQuery?.limit ?? TRENDS_PAGE_SIZE,
      });
      // A sort/category change (new publishedRequestId) supersedes this page —
      // dropping it prevents appending a different ordering to the new list.
      if (get().publishedRequestId !== requestId) return;
      set((state) => {
        // Dedup by id: a concurrent admin insert can shift the offset window and
        // repeat a row across pages; appending it twice would break React keys.
        const seen = new Set(state.items.map((i) => i.id));
        const fresh = data.items.filter((i) => !seen.has(i.id));
        // Advance the server offset by the response length (not items.length), so
        // an all-duplicate shifted page still moves forward instead of looping.
        const nextOffset = offset + data.items.length;
        return {
          items: [...state.items, ...fresh],
          categoryOptions: data.categoryOptions ?? state.categoryOptions,
          total: data.total,
          publishedOffset: nextOffset,
          hasMorePublished: data.items.length > 0 && nextOffset < data.total,
          loadingMore: false,
        };
      });
    } catch {
      // Keep what's loaded and let the next scroll retry; surfacing an error
      // banner mid-scroll would be more jarring than a silent retry.
      if (get().publishedRequestId === requestId) set({ loadingMore: false });
    }
  },

  forgetPublicLists: () =>
    set((state) => ({
      items: [],
      total: 0,
      loading: false,
      loadingMore: false,
      likedLoadingMore: false,
      publishedOffset: 0,
      hasMorePublished: false,
      publishedRequestId: state.publishedRequestId + 1,
      sections: null,
      sectionsRequestId: state.sectionsRequestId + 1,
      liked: null,
      likedRequestId: state.likedRequestId + 1,
      publicListsEpoch: state.publicListsEpoch + 1,
    })),

  applyTrendLike: (itemId, like) => {
    set((state) => {
      const patch = (item: GalleryItem) => (item.id === itemId ? withLike(item, like) : item);
      const known =
        state.items.find((item) => item.id === itemId) ??
        state.sections?.flatMap((section) => section.items).find((item) => item.id === itemId);
      return {
        items: state.items.map(patch),
        sections: state.sections?.map((section) => ({ ...section, items: section.items.map(patch) })) ?? null,
        liked: patchLikedList(state.liked, itemId, like, known),
      };
    });
  },
}));

export function useTrendCategoryLabel(): (category: string) => string {
  const options = useGalleryStore((state) => state.categoryOptions);
  const sections = useGalleryStore((state) => state.sections);
  return useCallback(
    (category: string) => trendCategoryLabel(category, options, sections ?? NO_SECTIONS),
    [options, sections],
  );
}
