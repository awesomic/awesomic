import { cva } from "class-variance-authority";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { GalleryItem, TrendSection } from "@/api/gallery";
import {
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Skeleton,
  useIsMobile,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { TREND_COVER_ASPECT_CLASS } from "@/lib/trend-submission-media";
import { type TrendsViewMode, trendsCuratedCategoryHref } from "@/lib/trends-url-state";

/** Cards per block on desktop: two full rows of the widest (3-column) grid. */
const DESKTOP_BLOCK_SIZE = 6;
/** Cards in the first block that load eagerly: the first desktop row, or what a phone sees first. */
const PRIORITY_CARDS = { desktop: 3, mobile: 2 } as const;
const SKELETON_BLOCKS = ["skeleton-a", "skeleton-b"] as const;
const SKELETON_CARDS = ["card-a", "card-b", "card-c"] as const;

type SectionsLayout = "grid" | "list" | "carousel";

/**
 * Shared by the blocks and the flat Trends list: two columns from md, three from xl, four only on very wide screens.
 * The phone shell gets the flat list as a grid too, so a wide phone shell (669px upright, short of md) takes two
 * columns rather than one ~540px card, and a Pro Max held sideways three, so a row fits its ~440px height.
 */
const TRENDS_GRID_CLASS =
  "grid grid-cols-1 gap-6 md:grid-cols-2 xl:grid-cols-3 min-[1800px]:grid-cols-4 phone-wide:grid-cols-2 phone-landscape-wide:grid-cols-3";
const TRENDS_LIST_CLASS = "flex flex-col gap-4";

/**
 * Desktop: a wrapping grid. Phone: one horizontal snap carousel per block,
 * contained so a sideways swipe never scrolls the page or triggers Back, with
 * the next card peeking in so the row reads as swipeable. The carousel bleeds
 * through the page's 3rem phone gutters (`studio-mobile-page-gutters`) so cards
 * scroll edge to edge instead of being cut at the gutter. Five-sixths of the row
 * suits a phone held upright; on a wider phone shell that card grows past the
 * screen's height (a 16:9 cover ~660px wide on a 440px-tall Pro Max held
 * sideways), so there a card takes a share of the row that shows two or three
 * of them and a peek of the next.
 */
const blockListVariants = cva("min-w-0", {
  variants: {
    layout: {
      grid: TRENDS_GRID_CLASS,
      list: TRENDS_LIST_CLASS,
      carousel:
        "-mx-12 flex snap-x snap-mandatory scroll-px-12 gap-3 overflow-x-auto overscroll-x-contain px-12 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
    },
  },
});

const blockItemVariants = cva("min-w-0", {
  variants: {
    layout: {
      grid: "",
      list: "",
      carousel: "w-5/6 shrink-0 snap-start phone-wide:w-5/12 phone-landscape:w-2/5 phone-landscape-wide:w-[30%]",
    },
  },
});

/** Light text with a soft shadow, readable over any part of a photo. */
const ON_IMAGE_TEXT = "text-white [text-shadow:0_1px_2px_rgb(0_0_0/0.45),0_0_12px_rgb(0_0_0/0.35)]";

/**
 * Section headings over a photo (the New page backdrop) use the on-image tone;
 * on Trends' plain background they stay default.
 */
const sectionHeadingVariants = cva("min-w-0 flex-1 truncate font-heading text-base font-semibold", {
  variants: {
    tone: {
      default: "text-foreground",
      "on-image": ON_IMAGE_TEXT,
    },
  },
  defaultVariants: { tone: "default" },
});

const seeAllVariants = cva("shrink-0", {
  variants: {
    tone: {
      default: "",
      "on-image": `${ON_IMAGE_TEXT} hover:bg-white/15 hover:text-white`,
    },
  },
  defaultVariants: { tone: "default" },
});

type SectionsTone = "default" | "on-image";

interface TrendsCategorySectionsProps {
  /** `null` until the first answer arrives; cached blocks keep rendering during a refresh. */
  sections: readonly TrendSection[] | null;
  error: string | null;
  onRetry: () => void;
  /** Renders one card; `priority` marks the first cards on screen so their poster loads first. */
  renderCard: (item: GalleryItem, options: { priority: boolean }) => ReactNode;
  className?: string | undefined;
  tone?: SectionsTone;
  /** Desktop card layout; phones always get the swipe carousel. */
  view?: TrendsViewMode;
}

/**
 * The All view of Trends: one block per non-empty category in admin order,
 * each headed by its category link and a "See all (N)" link into that
 * category's full grid.
 */
export function TrendsCategorySections({
  sections,
  error,
  onRetry,
  renderCard,
  className,
  tone = "default",
  view = "grid",
}: TrendsCategorySectionsProps) {
  const isMobile = useIsMobile();
  const layout: SectionsLayout = isMobile ? "carousel" : view;

  if (sections === null && error) {
    return (
      <Empty className={cn("border border-dashed border-border", className)} data-trend-sections-error>
        <EmptyHeader>
          <EmptyTitle>Trends didn't load</EmptyTitle>
          <EmptyDescription>Check your connection and try again.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline" onClick={onRetry}>
            Retry
          </Button>
        </EmptyContent>
      </Empty>
    );
  }

  if (sections === null) return <TrendsSectionsSkeleton layout={layout} className={className} />;

  const blocks = sections.filter((section) => section.items.length > 0);
  if (blocks.length === 0) {
    return (
      <Empty className={cn("border border-dashed border-border bg-muted", className)} data-trend-sections-empty>
        <EmptyHeader>
          <EmptyTitle>No trends yet</EmptyTitle>
          <EmptyDescription>Be the first to submit your best AI-made project.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  const priorityCount = isMobile ? PRIORITY_CARDS.mobile : PRIORITY_CARDS.desktop;
  const visibleCount = isMobile ? undefined : DESKTOP_BLOCK_SIZE;
  return (
    <div className={cn("flex min-w-0 flex-col gap-8", className)} data-trend-sections={layout}>
      {blocks.map((section, blockIndex) => {
        const headingId = `trend-section-${section.slug}`;
        return (
          <section key={section.slug} aria-labelledby={headingId} className="min-w-0" data-trend-section={section.slug}>
            <div className="mb-3 flex min-w-0 items-center gap-2">
              <h3 id={headingId} className={sectionHeadingVariants({ tone })}>
                <Link to={trendsCuratedCategoryHref(section.slug)} className="hover:underline">
                  {section.label}
                </Link>
              </h3>
              <Button asChild variant="ghost" size="sm" className={seeAllVariants({ tone })}>
                <Link
                  to={trendsCuratedCategoryHref(section.slug)}
                  aria-label={`See all ${section.total} ${section.label}`}
                >
                  See all ({section.total})
                  <ChevronRight />
                </Link>
              </Button>
            </div>
            <ul className={blockListVariants({ layout })}>
              {section.items.slice(0, visibleCount).map((item, index) => (
                <li key={item.id} className={blockItemVariants({ layout })}>
                  {renderCard(item, { priority: blockIndex === 0 && index < priorityCount })}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function TrendsSectionsSkeleton({ layout, className }: { layout: SectionsLayout; className?: string | undefined }) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-8", className)} data-trend-sections-loading>
      {SKELETON_BLOCKS.map((block) => (
        <div key={block} className="min-w-0">
          <Skeleton className="mb-3 h-6 w-40 rounded-md" />
          <div className={blockListVariants({ layout })}>
            {SKELETON_CARDS.map((card) => (
              <div key={card} className={blockItemVariants({ layout })}>
                <Skeleton className={`w-full rounded-xl ${TREND_COVER_ASPECT_CLASS}`} />
                <Skeleton className="mt-3 h-4 w-3/4 rounded-md" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
