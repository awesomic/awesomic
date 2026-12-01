import { Button } from "@/components/ui";

/**
 * Reaches the next page of history.
 *
 * The scroll sentinel loads it automatically, but the sentinel is invisible to
 * a keyboard and to a screen reader, so the same action is also a real button.
 * While a search is on, the label says what the wait is actually for: older
 * chats are being read for more matches.
 */
export function RecentsLoadMore({
  loading,
  searching,
  onLoadMore,
}: {
  loading: boolean;
  searching: boolean;
  onLoadMore: () => void;
}) {
  const label = loading
    ? searching
      ? "Searching older chats…"
      : "Loading more chats…"
    : searching
      ? "Continue searching older chats"
      : "Load more chats";
  return (
    <div className="flex justify-center">
      <Button type="button" size="sm" variant="ghost" disabled={loading} onClick={onLoadMore} aria-busy={loading}>
        {label}
      </Button>
      <span aria-live="polite" className="sr-only">
        {loading ? label : ""}
      </span>
    </div>
  );
}

/**
 * Nothing to show *yet*. Rows hidden on this device can empty the pages fetched
 * so far, so claiming "no matches" while older history is still reachable
 * would be a lie the user cannot argue with.
 */
export function RecentsSearchingOlder({
  loading,
  error,
  onLoadMore,
}: {
  loading: boolean;
  error: string | null;
  onLoadMore: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border bg-muted/40 px-4 py-8 text-center text-sm text-muted-foreground">
      <span>
        {error !== null
          ? "Couldn't read older chats."
          : loading
            ? "Searching older chats…"
            : "No matches in the chats loaded so far."}
      </span>
      <RecentsLoadMore loading={loading} searching onLoadMore={onLoadMore} />
    </div>
  );
}
