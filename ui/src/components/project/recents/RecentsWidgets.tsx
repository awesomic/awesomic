import { Link } from "react-router-dom";
import { Button, cn } from "@/components/ui";
import { AgentActivityWidget } from "../../agent-widgets/AgentActivityWidget";
import type { RecentsOverview } from "./use-recents-overview";

/** Most of a year on the desktop header card; about four months on the phone Activity tab. */
const RECENTS_ACTIVITY_WEEKS = { row: 44, stack: 17 } as const;

/**
 * The Recents Activity card. Running chats are not repeated here: the chat
 * list already shows each one working, with the agent's latest line. Desktop
 * shows it full width in the header, above the starters and prompt; the phone shows it on the Activity tab. A user with no agent time gets no card at all.
 */
export function RecentsWidgets({
  overview,
  currentUserId,
  layout,
}: {
  overview: RecentsOverview;
  currentUserId: string | null;
  layout: "row" | "stack";
}) {
  const { activity } = overview;
  if (!activity || !currentUserId) return null;
  return (
    <section
      aria-label="Your activity"
      className={cn(
        "grid grid-cols-1 gap-4 empty:hidden",
        // Sits in the Recents header, as wide as the prompt below it.
        layout === "row" && "mb-6 w-full",
      )}
    >
      <AgentActivityWidget
        activity={activity.activity}
        longestRunSeconds={activity.longestRunSeconds}
        longestRunDate={activity.longestRunDate}
        favouriteThisWeek={activity.favouriteThisWeek}
        totalTokens={activity.totalTokens}
        outputTokens={activity.outputTokens}
        // The "run longer" nudge lives on the profile; here the card stays small.
        isOwner={false}
        hideWhenEmpty
        maxWeeks={RECENTS_ACTIVITY_WEEKS[layout]}
        action={
          <Button asChild variant="outline" size="xs">
            <Link to={`/u/${currentUserId}`}>Profile</Link>
          </Button>
        }
      />
    </section>
  );
}
