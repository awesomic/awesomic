import type { ReactNode } from "react";
import { Card, CardAction, CardContent, CardHeader, CardTitle, cn } from "@/components/ui";
import type { ActivityDay, FavouriteThisWeek } from "../../api/profiles";
import { hasAgentActivity } from "../../lib/activity-calendar";
import { ActivityGraph, ActivityStreak } from "../profile/ActivityGraph";

/**
 * "Activity": agent time as the rainbow grid — a year, or only the weeks since
 * a light user's first run (`activityCalendarWeeks`). One card for every
 * surface that shows it (Recents on desktop and phone, the profile page).
 * With `hideWhenEmpty`, a user who has never run an agent sees no card at all
 * instead of a grey grid.
 */
export function AgentActivityWidget({
  activity,
  longestRunSeconds,
  longestRunDate,
  favouriteThisWeek,
  totalTokens,
  outputTokens,
  isOwner,
  hideWhenEmpty = false,
  action,
  titleId,
  maxWeeks,
  className,
}: {
  activity: ActivityDay[];
  longestRunSeconds: number;
  /** The day the longest run started; null shows no date. */
  longestRunDate: string | null;
  favouriteThisWeek: FavouriteThisWeek | null;
  /** Tokens over the grid's year; null hides the stat (a visitor, or an older worker). */
  totalTokens: number | null;
  /** The output share of `totalTokens`, for the token speed; null hides the speed. */
  outputTokens: number | null;
  isOwner: boolean;
  hideWhenEmpty?: boolean;
  /** Small link in the card's corner, e.g. to the profile. */
  action?: ReactNode;
  titleId?: string;
  /** Cap on week columns; Recents keeps the card small with the last few months. */
  maxWeeks?: number;
  className?: string;
}) {
  if (hideWhenEmpty && !hasAgentActivity(activity)) return null;
  return (
    <Card className={cn("h-full animate-in fade-in duration-200", className)}>
      <CardHeader>
        {/* A phone gives the card a stronger heading: it is the whole Activity tab there. */}
        <CardTitle className="flex flex-wrap items-center gap-x-3 gap-y-1 phone:text-xl! phone:font-bold!">
          <h2 id={titleId}>Activity</h2>
          <ActivityStreak activity={activity} {...(maxWeeks ? { maxWeeks } : {})} />
        </CardTitle>
        {action && <CardAction>{action}</CardAction>}
      </CardHeader>
      <CardContent>
        <ActivityGraph
          activity={activity}
          longestRunSeconds={longestRunSeconds}
          longestRunDate={longestRunDate}
          favouriteThisWeek={favouriteThisWeek}
          totalTokens={totalTokens}
          outputTokens={outputTokens}
          isOwner={isOwner}
          {...(maxWeeks ? { maxWeeks } : {})}
        />
      </CardContent>
    </Card>
  );
}
