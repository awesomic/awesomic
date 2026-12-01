import { useEffect, useState } from "react";
import { fetchSimilarTrends, type GalleryItem } from "@/api/gallery";
import { Skeleton } from "@/components/ui";
import { TREND_COVER_ASPECT_CLASS } from "@/lib/trend-submission-media";
import { GalleryCard } from "./GalleryCard";

/** Two rows of the 3-column grid. */
const SIMILAR_LIMIT = 6;
const SKELETON_KEYS = ["similar-a", "similar-b", "similar-c"] as const;

/**
 * "Similar trends" under a trend page: public trends in the same category,
 * closest by shared tags. Hidden when there are none or the lookup fails, so
 * the page never shows an empty or broken section.
 */
export function SimilarTrendsSection({ itemId }: { itemId: string }) {
  const [state, setState] = useState<{ id: string; items: GalleryItem[] | null } | null>(null);

  useEffect(() => {
    let active = true;
    fetchSimilarTrends(itemId, { limit: SIMILAR_LIMIT })
      .then((response) => {
        if (active) setState({ id: itemId, items: response.items });
      })
      .catch(() => {
        if (active) setState({ id: itemId, items: null });
      });
    return () => {
      active = false;
    };
  }, [itemId]);

  const settled = state?.id === itemId ? state : null;
  if (settled && !settled.items?.length) return null;

  return (
    <section aria-labelledby="similar-trends-heading" className="mt-10 min-w-0" data-similar-trends>
      <h2 id="similar-trends-heading" className="mb-3 font-heading text-base font-semibold text-foreground">
        Similar trends
      </h2>
      <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {settled?.items
          ? settled.items.map((item) => (
              <li key={item.id} className="min-w-0">
                <GalleryCard item={item} />
              </li>
            ))
          : SKELETON_KEYS.map((key) => (
              <li key={key} className="min-w-0">
                <Skeleton className={`w-full rounded-xl ${TREND_COVER_ASPECT_CLASS}`} />
                <Skeleton className="mt-3 h-4 w-3/4 rounded-md" />
              </li>
            ))}
      </ul>
    </section>
  );
}
