import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { fetchPublished, type GalleryItem } from "@/api/gallery";
import {
  COPY_TREND_PROMPT_LABEL,
  canCopyGalleryItem,
  startTrendRemix,
} from "@/components/gallery/copy-gallery-design-button";
import { galleryMediaUrl } from "@/components/gallery/use-gallery-video-playback";
import { Button, Card } from "@/components/ui";
import type { ShowcaseCategory } from "@/lib/showcase-citations";
import { resolveTrendTemplateMedia, TREND_COVER_ASPECT_CLASS } from "@/lib/trend-submission-media";
import { useAuthStore } from "@/stores/auth-store";
import { useTrendCategoryLabel } from "@/stores/gallery-store";

/** How many of a category's top public items are read to find one that can be remixed. */
const SHOWCASE_LOOKUP_LIMIT = 12;
const SHOWCASE_STALE_MS = 10 * 60_000;

/** The first item, in the gallery's own order, that can be remixed and has a poster to show; null when none can. */
export function pickShowcaseExample(items: readonly GalleryItem[]): GalleryItem | null {
  return items.find((item) => canCopyGalleryItem(item) && resolveTrendTemplateMedia(item).posterUrl) ?? null;
}

async function fetchShowcaseExample(category: ShowcaseCategory): Promise<GalleryItem | null> {
  const { items } = await fetchPublished({ category, limit: SHOWCASE_LOOKUP_LIMIT });
  return pickShowcaseExample(items);
}

/**
 * The live examples an agent answer points to with `showcase:<category>`. A
 * category with nothing to show renders nothing, so the row never shows an
 * empty card or a broken image.
 */
export function ShowcaseExampleRow({ categories }: { categories: readonly ShowcaseCategory[] }) {
  if (categories.length === 0) return null;
  return (
    <div className="my-2 grid max-w-xl grid-cols-3 gap-2" data-showcase-row>
      {categories.map((category) => (
        <ShowcaseExampleCard key={category} category={category} />
      ))}
    </div>
  );
}

function ShowcaseExampleCard({ category }: { category: ShowcaseCategory }) {
  const navigate = useNavigate();
  const signedIn = useAuthStore((state) => Boolean(state.user));
  const categoryLabel = useTrendCategoryLabel();
  const { data: item } = useQuery({
    queryKey: ["showcase-example", category],
    queryFn: () => fetchShowcaseExample(category),
    staleTime: SHOWCASE_STALE_MS,
  });
  if (!item) return null;
  const posterUrl = resolveTrendTemplateMedia(item).posterUrl;
  return (
    <Card padding="none" size="sm" className="overflow-hidden">
      {posterUrl ? (
        <img
          src={galleryMediaUrl(posterUrl)}
          alt={item.title}
          loading="lazy"
          className={`w-full bg-muted object-cover ${TREND_COVER_ASPECT_CLASS}`}
        />
      ) : null}
      <div className="flex min-w-0 flex-col gap-1 p-2">
        <span className="truncate text-xs text-muted-foreground uppercase">{categoryLabel(item.category)}</span>
        <span className="line-clamp-2 text-xs font-medium sm:text-sm">{item.title}</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="self-start"
          onClick={() => startTrendRemix(item, { navigate, signedIn })}
        >
          {COPY_TREND_PROMPT_LABEL}
        </Button>
      </div>
    </Card>
  );
}
