import { cva } from "class-variance-authority";
import { Check, ChevronDown, FileText, Globe, Search, Terminal, Wrench } from "lucide-react";
import type { ReactNode } from "react";
import type { AgentEventEnvelope } from "../../api/agent-session";
import { formatLocalClock } from "../../lib/local-time";
import {
  type MobileActivityEntry,
  type MobileActivityStatus,
  newestFirstActivity,
} from "../../lib/mobile-tool-activity";
import { personalConnectionOfEntry } from "../../lib/personal-connection";
import { cn } from "../../lib/utils";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui";
import { mobileActivityDetail } from "./MobileToolActivity";
import { PersonalConnectionIcon } from "./PersonalConnectionIcon";
import { PersonalConnectionRing } from "./PersonalConnectionRing";

const statusLabels: Record<MobileActivityStatus, string> = {
  running: "In progress",
  completed: "Completed",
  failed: "Failed",
  queued: "Pending",
  stopped: "Stopped",
};
const noStatusStyle = { running: "", completed: "", failed: "", queued: "", stopped: "" } satisfies Record<
  MobileActivityStatus,
  string
>;
/** Status colour for the label text, the badge dot and the rail dot of one timeline row. */
const timelineStatusVariants = cva("", {
  variants: {
    slot: {
      text: "inline-flex items-center gap-1.5 font-normal text-muted-foreground",
      dot: "size-2 rounded-full border border-warning",
      rail: "z-10 size-2 shrink-0 rounded-full bg-foreground",
    },
    status: noStatusStyle,
  },
  compoundVariants: [
    { slot: "text", status: "completed", class: "text-success" },
    { slot: "rail", status: "completed", class: "bg-success" },
    { slot: ["dot", "rail"], status: "running", class: "border-0 bg-running motion-safe:animate-pulse" },
  ],
});
const statusClass = (slot: "text" | "dot" | "rail", status: MobileActivityStatus | null | undefined) =>
  cn(timelineStatusVariants({ slot, status: status ?? undefined }));
const icons = { read: FileText, write: Wrench, search: Search, glob: Search, fetch: Globe, command: Terminal };

/** Reuse the existing activity projection and production tool/result renderers, newest first. */
export function DesktopSummaryTimeline({
  entries,
  renderEnvelope,
}: {
  entries: readonly MobileActivityEntry[];
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactNode;
}) {
  return (
    <ol aria-label="Activity history" className="m-0 list-none p-0">
      {newestFirstActivity(entries).map((entry) => (
        <TimelineRow key={entry.id} entry={entry} renderEnvelope={renderEnvelope} />
      ))}
    </ol>
  );
}

function TimelineRow({
  entry,
  renderEnvelope,
}: {
  entry: MobileActivityEntry;
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactNode;
}) {
  const tool = entry.envelopes.some((envelope) => envelope.content.type === "tool_use");
  const Icon = icons[entry.kind as keyof typeof icons] ?? Wrench;
  const clock = Date.parse(entry.createdAt);
  const detail = mobileActivityDetail(entry);
  const mark = personalConnectionOfEntry(entry.envelopes);
  const heading = (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      {tool ? <Icon className="mr-1 size-4 shrink-0" aria-hidden /> : null}
      <span className="font-medium text-foreground">{entry.label}</span>
      {Number.isFinite(clock) ? (
        <time dateTime={entry.createdAt} className="font-normal text-muted-foreground">
          {formatLocalClock(clock)}
        </time>
      ) : null}
      {entry.status ? (
        <span data-activity-status={entry.status} className={statusClass("text", entry.status)}>
          {entry.status === "completed" ? (
            <Check className="size-3.5" aria-hidden />
          ) : (
            <span aria-hidden className={statusClass("dot", entry.status)} />
          )}
          {statusLabels[entry.status]}
        </span>
      ) : null}
    </div>
  );
  return (
    <li data-activity-kind={entry.kind} className="group/timeline relative flex gap-6 pb-8 last:pb-0">
      <div className="relative flex w-3 shrink-0 justify-center pt-1.5 after:absolute after:bottom-0 after:top-5 after:w-px after:bg-border group-last/timeline:after:hidden">
        {mark ? (
          // A step that used the author's own connection wears the ring on the rail, outside the row's button.
          <PersonalConnectionRing mark={mark} appName={entry.label} className="z-10 -mt-1 self-start">
            <PersonalConnectionIcon kind={mark.kind} />
          </PersonalConnectionRing>
        ) : (
          <span aria-hidden className={statusClass("rail", entry.status)} />
        )}
      </div>
      {tool ? (
        <Collapsible className="min-w-0 flex-1">
          <CollapsibleTrigger className="group/entry flex w-full min-w-0 items-center rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <div className="min-w-0 flex-1">
              {heading}
              {detail && entry.kind === "command" ? (
                <div className="mt-2 flex min-h-9 min-w-0 items-center gap-2 rounded-md bg-muted/40 px-3 py-2 text-sm font-normal text-muted-foreground">
                  <span className="min-w-0 flex-1 truncate">{detail}</span>
                  <ChevronDown
                    className="size-3.5 shrink-0 transition-transform group-data-[state=open]/entry:rotate-180 motion-reduce:transition-none"
                    aria-hidden
                  />
                </div>
              ) : null}
            </div>
            {entry.kind !== "command" ? (
              <ChevronDown
                className="ml-2 size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]/entry:rotate-180 motion-reduce:transition-none"
                aria-hidden
              />
            ) : null}
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="space-y-3 pt-3">
              {entry.envelopes.map((envelope) => (
                <div key={envelope.id} className="min-w-0">
                  {renderEnvelope(envelope)}
                </div>
              ))}
            </div>
          </CollapsibleContent>
        </Collapsible>
      ) : (
        <div className="min-w-0 flex-1">
          {heading}
          <div className="mt-2 text-sm leading-relaxed text-muted-foreground">
            {detail ? (
              <p>{detail}</p>
            ) : (
              entry.envelopes.map((envelope) => <div key={envelope.id}>{renderEnvelope(envelope)}</div>)
            )}
          </div>
        </div>
      )}
    </li>
  );
}
