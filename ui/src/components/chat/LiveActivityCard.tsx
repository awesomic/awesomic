import { cva } from "class-variance-authority";
import { Bot, Check, CircleAlert, LoaderCircle } from "lucide-react";
import { type ReactElement, type ReactNode, useMemo } from "react";
import type { AgentEventEnvelope } from "../../api/agent-session";
import { useAppDirectoryRevision } from "../../hooks/use-app-identities";
import { useSecondClock } from "../../hooks/use-second-clock";
import { AGENT_PROVIDER_LOGOS, AGENT_PROVIDER_NAMES } from "../../lib/agent-provider-logos";
import type { AgentPlan } from "../../lib/agent-task-plan";
import {
  formatActivityAge,
  type LiveActivityAgent,
  type LiveActivityPlan,
  summarizeLiveActivity,
} from "../../lib/live-activity";
import { liveActivityNow } from "../../lib/live-agent-activity-label";
import { cn } from "../../lib/utils";
import { selectLiveActivity, useChatSessionStore } from "../../stores/chat-session-store";
import { Progress } from "../ui";

const MAX_AGENT_ROWS = 3;
const MAX_PLAN_ROWS = 6;

/** Classes for the card's one trigger: its overlay makes the whole card the tap target. */
export const LIVE_ACTIVITY_TRIGGER_OVERLAY =
  "after:absolute after:inset-0 after:z-10 after:rounded-2xl after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring";
const PLAN_STATUS_LABELS = { done: "Done", current: "Now", pending: "Next" } as const;

/** Every row puts its marker in this fixed column, so icons line up and all text starts at one edge. */
const RAIL = "flex size-5 shrink-0 items-center justify-center";
/** Indent for text with no marker of its own: the rail plus the row gap. */
const RAIL_INDENT = "pl-7.5";

const planMarkVariants = cva("flex size-3.5 items-center justify-center rounded-full", {
  variants: {
    status: {
      done: "bg-foreground/80 text-background",
      current: "text-running",
      pending: "border border-muted-foreground/70",
    },
  },
});
const planLabelVariants = cva("min-w-0 truncate", {
  variants: {
    status: { done: "text-muted-foreground", current: "font-medium text-foreground", pending: "text-muted-foreground" },
  },
});
const agentDotVariants = cva("absolute -right-1 -bottom-1 size-2 rounded-full ring-2 ring-background", {
  variants: {
    status: { running: "bg-running", done: "bg-success", failed: "bg-warning", stopped: "bg-muted-foreground" },
  },
});
const agentNameVariants = cva("block truncate", {
  variants: {
    status: {
      running: "text-foreground",
      done: "text-muted-foreground",
      failed: "text-foreground",
      stopped: "text-muted-foreground",
    },
  },
});

/**
 * A running turn's collapsed Summary in plain words: what is happening now (passed to `header`,
 * which owns the card's one trigger), the last finished action and its age, the newest thought,
 * the turn's agents and its plan. Two type sizes (body and caption) on one marker column;
 * static rows; one clock ticks per card.
 */
export function LiveActivityCard({
  envelopes,
  plan,
  compacting = false,
  turnModel,
  header,
}: {
  envelopes: readonly AgentEventEnvelope[];
  plan: AgentPlan | null;
  compacting?: boolean;
  /** The running turn's model; agents that name no runtime of their own show its logo. */
  turnModel?: string | undefined;
  header: (now: ReactElement) => ReactNode;
}): ReactElement {
  const appDirectoryRevision = useAppDirectoryRevision();
  // The model's live phase, newer than every row here (the store clears it when the next row lands).
  const liveActivity = useChatSessionStore(selectLiveActivity);
  const liveNow = liveActivity ? liveActivityNow(liveActivity) : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: appDirectoryRevision keys the shared app directory the summary reads
  const activity = useMemo(
    () => summarizeLiveActivity(envelopes, plan, compacting, turnModel, liveNow),
    // The revision renames connected-app steps once their app names arrive.
    [envelopes, plan, compacting, turnModel, liveNow, appDirectoryRevision],
  );
  const nowMs = useSecondClock();
  const workingAgents = activity.agents.filter((agent) => agent.status === "running").length;
  const lastAge = activity.last?.atMs != null ? formatActivityAge(activity.last.atMs, nowMs) : null;
  return (
    <div data-testid="live-activity-card" className="relative flex min-w-0 flex-col gap-3 p-4 text-sm leading-5">
      <div className="flex flex-col gap-1">
        {header(
          <span className="flex min-w-0 flex-1 items-center gap-2.5">
            <span aria-hidden className={RAIL}>
              <span className="size-2 rounded-full bg-running motion-safe:animate-pulse" />
            </span>
            <span className="min-w-0 truncate font-semibold text-foreground">{activity.now}</span>
          </span>,
        )}
        {activity.last ? (
          <p data-last-failed={activity.last.failed} className="m-0 flex min-w-0 items-center gap-2.5">
            <span aria-hidden className={RAIL}>
              {activity.last.failed ? (
                <CircleAlert className="size-3.5 text-warning" />
              ) : (
                <Check className="size-3.5 text-success" strokeWidth={2.5} />
              )}
            </span>
            <span className="flex min-w-0 items-baseline gap-1">
              <span className="min-w-0 truncate text-foreground">Last: {activity.last.label}</span>
              {lastAge ? <span className="shrink-0 tabular-nums text-muted-foreground">· {lastAge}</span> : null}
            </span>
          </p>
        ) : null}
        {activity.thought ? (
          <p className={cn("m-0 line-clamp-2 break-words text-muted-foreground", RAIL_INDENT)}>{activity.thought}</p>
        ) : null}
      </div>
      {activity.agents.length > 0 ? (
        <section aria-label="Agents" className="flex flex-col gap-2 border-t border-border/60 pt-3">
          <SectionHeading
            label="Agents"
            detail={workingAgents > 0 ? `${workingAgents} working` : `${activity.agents.length} finished`}
          />
          <ul className="m-0 list-none space-y-2 p-0">
            {activity.agents.slice(0, MAX_AGENT_ROWS).map((agent) => (
              <AgentRow key={agent.id} agent={agent} nowMs={nowMs} />
            ))}
          </ul>
          {activity.agents.length > MAX_AGENT_ROWS ? (
            <p className={cn("m-0 text-xs text-muted-foreground", RAIL_INDENT)}>
              +{activity.agents.length - MAX_AGENT_ROWS} more
            </p>
          ) : null}
        </section>
      ) : null}
      {activity.plan ? (
        <section aria-label="Plan" className="flex flex-col gap-2 border-t border-border/60 pt-3">
          <SectionHeading label="Plan" detail={`Step ${activity.plan.step} of ${activity.plan.items.length}`} />
          <div className={RAIL_INDENT}>
            <Progress
              aria-label={`${activity.plan.done} of ${activity.plan.items.length} plan steps done`}
              value={(activity.plan.done / activity.plan.items.length) * 100}
              className="h-1 [&>[data-slot=progress-indicator]]:bg-foreground/80"
            />
          </div>
          <PlanSteps items={activity.plan.items} current={activity.plan.current} />
        </section>
      ) : null}
    </div>
  );
}

function SectionHeading({ label, detail }: { label: string; detail: string }): ReactElement {
  return (
    <p className={cn("m-0 flex items-center justify-between gap-3 text-xs text-muted-foreground", RAIL_INDENT)}>
      <span className="font-medium">{label}</span>
      <span className="tabular-nums">{detail}</span>
    </p>
  );
}

/** At most MAX_PLAN_ROWS steps, always including the one under way, with counts for the rest. */
function PlanSteps({ items, current }: { items: LiveActivityPlan["items"]; current: number }): ReactElement {
  const start = Math.max(0, Math.min((current < 0 ? items.length : current) - 2, items.length - MAX_PLAN_ROWS));
  const visible = items.slice(start, start + MAX_PLAN_ROWS);
  const after = items.length - start - visible.length;
  return (
    <>
      {start > 0 ? (
        <p className={cn("m-0 text-xs text-muted-foreground", RAIL_INDENT)}>
          +{start} earlier {start === 1 ? "step" : "steps"}
        </p>
      ) : null}
      <ol className="m-0 list-none space-y-1.5 p-0">
        {visible.map((item, index) => (
          <li
            key={`${start + index}-${item.label}`}
            data-plan-status={item.status}
            className="flex min-w-0 items-center gap-2.5"
          >
            <span aria-hidden className={RAIL}>
              {item.status === "current" ? (
                <LoaderCircle className="size-3.5 text-running motion-safe:animate-spin" />
              ) : (
                <span className={planMarkVariants({ status: item.status })}>
                  {item.status === "done" ? <Check className="size-2.5" strokeWidth={3.5} /> : null}
                </span>
              )}
            </span>
            <span className={planLabelVariants({ status: item.status })}>
              <span className="sr-only">{PLAN_STATUS_LABELS[item.status]}: </span>
              {item.label}
            </span>
          </li>
        ))}
      </ol>
      {after > 0 ? (
        <p className={cn("m-0 text-xs text-muted-foreground", RAIL_INDENT)}>
          +{after} more {after === 1 ? "step" : "steps"}
        </p>
      ) : null}
    </>
  );
}

function AgentRow({ agent, nowMs }: { agent: LiveActivityAgent; nowMs: number }): ReactElement {
  const status =
    agent.status === "failed"
      ? "Failed"
      : agent.status === "stopped"
        ? "Stopped"
        : agent.status === "done"
          ? "Done"
          : agent.atMs != null
            ? formatActivityAge(agent.atMs, nowMs)
            : "Working";
  const runtime = agent.provider ? AGENT_PROVIDER_NAMES[agent.provider] : null;
  return (
    <li
      data-agent-status={agent.status}
      data-agent-runtime={agent.provider ?? undefined}
      className="flex min-w-0 items-center gap-2.5"
    >
      <span
        aria-hidden
        title={runtime ?? undefined}
        className={cn(RAIL, "relative rounded-full bg-background", !agent.provider && "border border-border")}
      >
        {agent.provider ? (
          <img
            src={AGENT_PROVIDER_LOGOS[agent.provider]}
            alt=""
            className="size-full rounded-full border border-border object-contain p-px"
          />
        ) : (
          <Bot className="size-3.5 text-foreground" />
        )}
        <span className={agentDotVariants({ status: agent.status })} />
      </span>
      <span className="min-w-0 flex-1">
        <span className={agentNameVariants({ status: agent.status })}>
          {runtime ? <span className="sr-only">{runtime} agent: </span> : null}
          {agent.name}
        </span>
        {agent.doing ? (
          <span className="block truncate text-xs leading-4 text-muted-foreground">{agent.doing}</span>
        ) : null}
      </span>
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
        {agent.status === "running" ? <span className="sr-only">Working, </span> : null}
        {status}
      </span>
    </li>
  );
}
