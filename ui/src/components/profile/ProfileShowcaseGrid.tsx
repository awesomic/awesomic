import { useRef, useState } from "react";
import { toast } from "sonner";
import type { GalleryItem } from "@/api/gallery";
// Relative imports: the `@/` alias flakes in bun test from this new directory,
// silently dropping unrelated specs (AGENTS.md § Conditional gotchas).
import { reorderShowcase } from "../../api/profiles";
import { hasReadyGalleryPublicMedia } from "../../lib/gallery-motion-cover";
import { moveItemTo } from "../../lib/reorder-list";
import { GalleryCard } from "../gallery/GalleryCard";

interface ProfileShowcaseGridProps {
  userId: string;
  isOwner: boolean;
  items: GalleryItem[];
  /**
   * Lift a successful (optimistic) reorder up to the parent so the new order
   * survives a remount. Radix unmounts inactive <TabsContent>, so without this
   * the reorder would visibly revert on an Activity↔Showcase tab switch until a
   * full refetch.
   */
  onReorder?: (items: GalleryItem[]) => void;
}

// Local `order` is seeded from `items` and re-seeded on remount. The parent keys
// this by the item *set* (not order), so a reorder doesn't churn a remount, and
// `onReorder` keeps the parent in sync for when a remount does happen.
export function ProfileShowcaseGrid({ userId, isOwner, items, onReorder }: ProfileShowcaseGridProps) {
  const [order, setOrder] = useState<GalleryItem[]>(items);
  const visibleOrder = order.filter(hasReadyGalleryPublicMedia);
  const dragItemRef = useRef<string | null>(null);
  const dragOverItemRef = useRef<string | null>(null);

  async function handleDrop() {
    const from = dragItemRef.current;
    const to = dragOverItemRef.current;
    dragItemRef.current = null;
    dragOverItemRef.current = null;
    if (!from || !to || from === to) return;

    const next = moveItemTo(order, (i) => i.id, from, to);
    if (next === order) return;

    const previous = order;
    setOrder(next); // optimistic: flip before the await (AGENTS.md § Conditional gotchas)
    onReorder?.(next); // keep parent in sync so a remount reseeds the new order
    try {
      await reorderShowcase(
        userId,
        next.map((i) => i.id),
      );
    } catch {
      setOrder(previous); // revert on failure
      onReorder?.(previous);
      toast.error("Couldn't save the new order");
    }
  }

  if (visibleOrder.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border bg-muted px-6 py-12 text-center">
        <p className="font-heading text-sm font-semibold text-foreground">No showcase yet</p>
        <p className="mt-1 text-sm text-muted-foreground">
          {isOwner
            ? "Submit your best generations to Trends - approved ones appear here."
            : "This user hasn't showcased any pages yet."}
        </p>
      </div>
    );
  }

  return (
    <ul className="style-mira grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {visibleOrder.map((item) => (
        <li
          key={item.id}
          draggable={isOwner}
          onDragStart={isOwner ? () => (dragItemRef.current = item.id) : undefined}
          onDragOver={
            isOwner
              ? (e) => {
                  e.preventDefault();
                  dragOverItemRef.current = item.id;
                }
              : undefined
          }
          onDrop={isOwner ? handleDrop : undefined}
          className={isOwner ? "cursor-grab active:cursor-grabbing" : ""}
        >
          {/* href makes the card a crawlable <a> (SEO); see GalleryCard. */}
          <GalleryCard item={item} href={`/showcase/${item.id}`} />
        </li>
      ))}
    </ul>
  );
}
