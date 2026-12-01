import { useEffect, useState } from "react";
import { toast } from "sonner";
import { type BlockedCreator, fetchBlockedCreators, unblockCreator } from "@/api/user-blocks";
import { Button } from "@/components/ui";

export const BLOCKED_CREATORS_TITLE = "Blocked creators";

// The API's own message, like other failed requests in the app.
const showError = (error: unknown) => toast.error(error instanceof Error ? error.message : String(error));

/** The creators this account blocked, each with Unblock (iOS app only; mounted by the account panel). */
export function BlockedCreatorsSection() {
  // null until the list loads, so the empty state never stands in for a pending or failed load.
  const [blocks, setBlocks] = useState<BlockedCreator[] | null>(null);

  useEffect(() => {
    fetchBlockedCreators().then(setBlocks, showError);
  }, []);

  async function unblock(creator: BlockedCreator) {
    // Optimistic: the row leaves at once and comes back if the server refuses.
    setBlocks((current) => current?.filter((row) => row.userId !== creator.userId) ?? null);
    try {
      await unblockCreator(creator.userId);
    } catch (error) {
      setBlocks((current) => [creator, ...(current ?? [])]);
      showError(error);
    }
  }

  return (
    <section className="mt-5 rounded-lg border border-border bg-background p-3" aria-label={BLOCKED_CREATORS_TITLE}>
      <p className="text-sm font-medium text-foreground">{BLOCKED_CREATORS_TITLE}</p>
      <p className="mt-1 text-xs leading-5 text-muted-foreground">
        You don't see their work in Trends or on their profile.
      </p>
      {blocks === null ? null : blocks.length === 0 ? (
        <p className="mt-2 text-xs leading-5 text-muted-foreground">You haven't blocked anyone.</p>
      ) : (
        <ul className="mt-2 flex flex-col divide-y divide-border">
          {blocks.map((creator) => (
            <li key={creator.userId} className="flex items-center gap-3 py-2">
              <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                {creator.name ?? "Private creator"}
                <span className="block text-xs text-muted-foreground">
                  Blocked {new Date(creator.createdAt).toLocaleDateString()}
                </span>
              </span>
              <Button type="button" variant="outline" size="sm" onClick={() => void unblock(creator)}>
                Unblock
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
