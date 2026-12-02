import type { ProjectActivityEntry } from "@/api/projects";
import { Badge } from "@/components/ui";
import { displayEmail } from "@/lib/display-email";
import { relativeTimeCompact } from "@/lib/relative-time";

interface ProjectActivityFeedProps {
  activity: ProjectActivityEntry[];
}

const EMPTY_ACTIVITY: ProjectActivityEntry[] = [];

export function ProjectActivityFeed({ activity = EMPTY_ACTIVITY }: ProjectActivityFeedProps) {
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="cn-font-heading text-sm font-semibold text-foreground">History</h2>
        <Badge variant="secondary">{activity.length}</Badge>
      </div>
      <ActivityList activity={activity} />
    </div>
  );
}

function ActivityList({ activity }: { activity: ProjectActivityEntry[] }) {
  return (
    <div className="flex max-h-72 flex-col gap-1.5 overflow-y-auto">
      {activity.map((entry) => (
        <div key={entry.id} className="rounded-md border border-border bg-muted/40 px-3 py-2">
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs font-medium text-foreground">{entry.summary}</p>
            <span className="shrink-0 text-xs text-muted-foreground">{relativeTimeCompact(entry.createdAt)}</span>
          </div>
          <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
            <span>{entry.actorName || displayEmail(entry.actorEmail) || "System"}</span>
            <span className="text-muted-foreground/60">•</span>
            <span className="capitalize">{entry.entityKind}</span>
          </div>
        </div>
      ))}
      {activity.length === 0 && (
        <div className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
          No activity yet. Upload files or change sharing to start the project history.
        </div>
      )}
    </div>
  );
}
