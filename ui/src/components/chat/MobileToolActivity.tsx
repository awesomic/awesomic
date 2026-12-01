import { cva } from "class-variance-authority";
import {
  Activity,
  BookOpen,
  ChevronRight,
  Circle,
  Clock3,
  FileText,
  Globe,
  Image,
  ListChecks,
  MessageCircle,
  Plug,
  Search,
  Sparkle,
  Sparkles,
  Terminal,
  Users,
  Wrench,
  X,
} from "lucide-react";
import { type ReactElement, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { AgentEventEnvelope, AgentSessionStatus } from "../../api/agent-session";
import { useAppDirectoryRevision } from "../../hooks/use-app-identities";
import type { AgentPlan } from "../../lib/agent-task-plan";
import { resolveAgentToolLogo } from "../../lib/agent-tool-logos";
import { browseToolPage } from "../../lib/browse-tool-page";
import { describeConnectedAppTool, personalAppToolkits, usedAppToolkits } from "../../lib/connected-app-tools";
import { displayPaths } from "../../lib/display-paths";
import { formatLocalClock } from "../../lib/local-time";
import {
  buildMobileActivityEntries,
  groupMobileActivityRows,
  liveActivityGroupIndex,
  type MobileActivityEntry,
  type MobileActivityStatus,
  mobileActivityReasoningGist,
  mobileActivitySteps,
  mobileActivitySummary,
  mobileActivityTitle,
  newestFirstActivity,
} from "../../lib/mobile-tool-activity";
import {
  collapsedPersonalMark,
  personalConnectionLabel,
  personalConnectionOfEntry,
} from "../../lib/personal-connection";
import type { ReportedBackgroundWork } from "../../lib/reported-background-work";
import { buildSubAgentRuns } from "../../lib/sub-agent-runs";
import { previewToolScalar } from "../../lib/tool-payload-preview";
import { cn } from "../../lib/utils";
import { AppLogo } from "../apps/AppLogo";
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from "../ui";
import { LIVE_ACTIVITY_TRIGGER_OVERLAY, LiveActivityCard } from "./LiveActivityCard";
import { PersonalConnectionIcon } from "./PersonalConnectionIcon";
import { PersonalConnectionRing, personalConnectionRingVariants } from "./PersonalConnectionRing";
import { SubAgentRunList, withoutSubAgentRuns } from "./SubAgentRunCard";
import { commandFromInput, pathFromInput, toolSubtitle } from "./ToolUseCard";
import { UsedAppIcons } from "./UsedAppIcons";

const TYPE_ICONS = {
  read: FileText,
  write: FileText,
  glob: FileText,
  search: Search,
  fetch: Globe,
  command: Terminal,
  question: MessageCircle,
  confirmation: ListChecks,
  asset: Image,
  unknown: Wrench,
  generic: Plug,
  thinking: Circle,
  context: BookOpen,
  generating: Sparkles,
  summary: Activity,
  agent: Users,
};
const STATUS_LABELS: Record<MobileActivityStatus, string> = {
  running: "In progress",
  completed: "Completed",
  failed: "Failed",
  queued: "Queued",
  stopped: "Stopped",
};

/** The step's icon, ringed when the call used the turn author's own connection in a shared chat. */
function ActivityTypeIcon({ entry }: { entry: MobileActivityEntry }) {
  return (
    <PersonalConnectionRing
      mark={personalConnectionOfEntry(entry.envelopes)}
      appName={entry.label}
      size="sm"
      className="self-start"
    >
      <ActivityTypeGlyph entry={entry} />
    </PersonalConnectionRing>
  );
}

function ActivityTypeGlyph({ entry }: { entry: MobileActivityEntry }) {
  const payload = entry.envelopes[0]?.content;
  const [failedLogo, setFailedLogo] = useState<string | null>(null);
  let logo: string | null = null;
  const connectedApp =
    payload?.type === "tool_use" ? describeConnectedAppTool(payload.toolName, payload.input)?.app : null;
  if (connectedApp) return <AppLogo name={connectedApp.name} logoUrl={connectedApp.logoUrl} size="sm" />;
  if (payload?.type === "tool_use") {
    const slug = payload.toolName.split("__")[1]?.replace(/^tool_/, "") ?? payload.toolName;
    logo = resolveAgentToolLogo({ slug, displayName: entry.label }).src;
    if (!logo && entry.kind === "fetch")
      logo = browseToolPage(payload.toolName, payload.input, undefined)?.faviconUrl ?? null;
  }
  const Icon = TYPE_ICONS[entry.kind];
  if (logo && failedLogo !== logo)
    return (
      <img
        src={logo}
        alt=""
        referrerPolicy="no-referrer"
        onError={() => setFailedLogo(logo)}
        className="size-5 object-contain"
      />
    );
  return <Icon aria-hidden="true" className={cn("size-5", entry.kind === "thinking" && "size-2.5 fill-current")} />;
}

const statusDotVariants = cva("size-1.5 rounded-full", {
  variants: {
    status: {
      running: "bg-running motion-safe:animate-pulse",
      completed: "bg-success",
      failed: "bg-warning",
      queued: "bg-muted-foreground",
      stopped: "bg-muted-foreground",
    } satisfies Record<MobileActivityStatus, string>,
  },
});

function ActivityStatus({ status }: { status: MobileActivityStatus | null }) {
  if (!status) return null;
  return (
    <span
      data-activity-status={status}
      className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
    >
      <span aria-hidden="true" className={statusDotVariants({ status })} />
      {STATUS_LABELS[status]}
    </span>
  );
}

export function mobileActivityDetail(entry: MobileActivityEntry): string | null {
  if (entry.detail) return entry.detail;
  const payload = entry.envelopes[0]?.content;
  // A failed subagent's row says why it failed, in the provider's own words.
  if (payload?.type === "sub_agent")
    return payload.kind === "errored" && payload.failureCause ? displayPaths(payload.failureCause) : null;
  if (payload?.type !== "tool_use") return null;
  // A connected-app step is its app's logo and name: no inputs, call count or action.
  if (describeConnectedAppTool(payload.toolName, payload.input)) return null;
  if (entry.envelopes.length > 1)
    return `${entry.envelopes.length} ${entry.kind === "command" ? "commands" : "tool calls"}`;
  // previewToolScalar bounds and redacts; it returns "" (not null) when there is nothing to show.
  return (
    previewToolScalar(displayPaths(commandFromInput(payload.input) ?? pathFromInput(payload.input) ?? ""), 240) ||
    toolSubtitle(payload.toolName, payload.input) ||
    null
  );
}

interface MobileActivityRow {
  key: string;
  kind: string;
  content: ReactElement;
  activityEnvelopes?: readonly AgentEventEnvelope[];
  activitySessionStatus?: AgentSessionStatus | null;
  activityReportedBackgroundWork?: ReportedBackgroundWork;
  turnPart?: string | undefined;
}

const NO_REPORTED_BACKGROUND_WORK: ReportedBackgroundWork = { activeTasks: [], stoppedAtTurnEnd: null };

/**
 * Phone presentation of the chat timeline: each contiguous run of activity rows
 * becomes one summary row; messages and feedback cards pass through untouched.
 */
export function presentMobileActivityRows<T extends MobileActivityRow>(
  rows: readonly T[],
  sessionStatus: AgentSessionStatus | null,
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactNode,
  /** The running turn's plan; only the card of a turn that is still working shows it. */
  livePlan: AgentPlan | null = null,
  /** The running turn's model, for the live card's agent logos. */
  liveModel?: string,
): T[] {
  const groups = groupMobileActivityRows(rows);
  let lastTurnStart = -1;
  groups.forEach(({ row }, index) => {
    if (row.turnPart === "turn-start") lastTurnStart = index;
  });
  const liveIndex = liveActivityGroupIndex(groups, sessionStatus);
  return groups.map(({ row, envelopes, reportedBackgroundWork }, index) =>
    envelopes
      ? {
          ...row,
          kind: "activity",
          content: (
            <MobileToolActivity
              envelopes={envelopes}
              sessionStatus={row.activitySessionStatus ?? sessionStatus}
              endedByNextTurn={index < lastTurnStart}
              reportedBackgroundWork={reportedBackgroundWork ?? NO_REPORTED_BACKGROUND_WORK}
              renderEnvelope={renderEnvelope}
              live={index === liveIndex}
              plan={index === liveIndex ? livePlan : null}
              model={index === liveIndex ? liveModel : undefined}
            />
          ),
        }
      : row,
  );
}

export function MobileToolActivity({
  envelopes,
  sessionStatus,
  endedByNextTurn = false,
  reportedBackgroundWork,
  renderEnvelope,
  live = false,
  plan = null,
  model,
}: {
  envelopes: readonly AgentEventEnvelope[];
  sessionStatus: AgentSessionStatus | null;
  /** A newer user message started the next turn, so this one is over even if it last asked a question. */
  endedByNextTurn?: boolean;
  reportedBackgroundWork: ReportedBackgroundWork;
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactNode;
  /** This is the still-working turn's group (`liveActivityGroupIndex`), shown as the live card. */
  live?: boolean;
  plan?: AgentPlan | null;
  /** The turn's model, for agent logos on the live card. */
  model?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const triggerRef = useRef<HTMLButtonElement>(null);
  /** The card in either form; its trigger takes focus back when the button that opened the sheet is gone. */
  const cardRef = useRef<HTMLDivElement>(null);
  const scrollPosition = useRef<{ element: HTMLElement; top: number } | null>(null);
  const appDirectoryRevision = useAppDirectoryRevision();
  // biome-ignore lint/correctness/useExhaustiveDependencies: appDirectoryRevision keys the shared app directory the derivation reads
  const entries = useMemo(
    () => buildMobileActivityEntries(envelopes, sessionStatus, reportedBackgroundWork, nowMs),
    // The revision re-labels connected-app rows once their app names arrive.
    [envelopes, nowMs, reportedBackgroundWork, sessionStatus, appDirectoryRevision],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: appDirectoryRevision keys the shared app directory the derivation reads
  const usedApps = useMemo(() => usedAppToolkits(envelopes), [envelopes, appDirectoryRevision]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: appDirectoryRevision keys the shared app directory the derivation reads
  const personalApps = useMemo(() => personalAppToolkits(envelopes), [envelopes, appDirectoryRevision]);
  const personalMark = useMemo(
    () =>
      collapsedPersonalMark(
        envelopes,
        usedApps.some((toolkit) => personalApps.has(toolkit)),
      ),
    [envelopes, usedApps, personalApps],
  );
  // Inside the card's button the ring is drawn only; each step below explains it on tap.
  const personalSummary = personalMark ? (
    <span data-personal-connection-summary className={personalConnectionRingVariants()}>
      <PersonalConnectionIcon kind={personalMark.kind} />
      <span className="sr-only">{personalConnectionLabel(personalMark)}</span>
    </span>
  ) : null;
  const hasActiveBackgroundWork = entries.some((entry) => entry.detail !== undefined);
  useEffect(() => {
    if (!hasActiveBackgroundWork) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [hasActiveBackgroundWork]);
  const summary = mobileActivitySummary(entries);
  const subAgentRuns = useMemo(() => buildSubAgentRuns(envelopes), [envelopes]);
  // run_agent children get their own cards below the turn's card; the live card keeps to the root agent's work.
  const liveCardEnvelopes = useMemo(() => withoutSubAgentRuns(envelopes, subAgentRuns), [envelopes, subAgentRuns]);
  /** The sheet returns the chat to where it was when it closes. */
  const rememberChatScroll = () => {
    const element = triggerRef.current?.closest<HTMLElement>('section[aria-label="Chat conversation"]');
    if (element) scrollPosition.current = { element, top: element.scrollTop };
  };
  if (!entries.length) return null;
  const runList = (
    <SubAgentRunList
      runs={subAgentRuns}
      renderEnvelope={renderEnvelope}
      turnEnded={!live}
      className="my-2 min-w-0 space-y-2"
    />
  );
  const steps = mobileActivitySteps(entries);
  const title = mobileActivityTitle(sessionStatus, endedByNextTurn);
  const stepCount = `${steps.length} ${steps.length === 1 ? "step" : "steps"}`;
  return (
    <>
      <Drawer open={open} onOpenChange={setOpen}>
        {live ? (
          // A working turn opens straight into the Summary sheet; its steps never unfold inside the chat.
          <div
            ref={cardRef}
            data-testid="mobile-tool-activity"
            data-activity-title={title}
            className={activityCardVariants({ live })}
          >
            <LiveActivityCard
              envelopes={liveCardEnvelopes}
              plan={plan}
              compacting={sessionStatus === "compacting"}
              turnModel={model}
              header={(now) => (
                <DrawerTrigger
                  ref={triggerRef}
                  onClick={rememberChatScroll}
                  className={cn(
                    "flex w-full min-w-0 items-center gap-3 text-left focus:outline-none",
                    LIVE_ACTIVITY_TRIGGER_OVERLAY,
                  )}
                >
                  {now}
                  <span className="sr-only">
                    {title}
                    {steps.length ? ` · ${stepCount}` : null}
                  </span>
                  <UsedAppIcons toolkits={usedApps} personal={personalApps} />
                  {personalSummary}
                  <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                </DrawerTrigger>
              )}
            />
          </div>
        ) : (
          <Collapsible
            ref={cardRef}
            open={expanded}
            onOpenChange={setExpanded}
            data-testid="mobile-tool-activity"
            data-activity-title={title}
            className={activityCardVariants({ live })}
          >
            <CollapsibleTrigger className="group/card flex min-h-11 w-full min-w-0 items-center gap-3 px-4 py-2.5 text-left text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
              <Clock3 aria-hidden="true" className="size-4 shrink-0 text-foreground" />
              <span className="min-w-0 flex-1 truncate">
                <span className="font-medium text-foreground">{title}</span>
                {steps.length ? <span className="text-muted-foreground"> · {stepCount}</span> : null}
                <span className="sr-only">: {summary}</span>
              </span>
              <UsedAppIcons toolkits={usedApps} personal={personalApps} />
              {personalSummary}
              <ChevronRight
                aria-hidden="true"
                className="size-4 shrink-0 text-foreground transition-transform group-data-[state=open]/card:-rotate-90"
              />
            </CollapsibleTrigger>
            <CollapsibleContent>
              {steps.length ? (
                <ol aria-label="Steps" className="m-0 list-none px-4 pb-2 pt-2">
                  {steps.map((entry) => (
                    <ActivityStepRow key={entry.id} entry={entry} />
                  ))}
                </ol>
              ) : null}
              <div className="mx-4 border-t border-border" />
              <Button
                ref={triggerRef}
                variant="row"
                size="lg"
                aria-haspopup="dialog"
                onClick={() => {
                  rememberChatScroll();
                  setOpen(true);
                }}
              >
                <Sparkle aria-hidden="true" className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate text-left">View full process</span>
                <ChevronRight aria-hidden="true" className="size-4 shrink-0" />
              </Button>
            </CollapsibleContent>
          </Collapsible>
        )}
        <DrawerContent
          data-mobile-tool-activity-sheet="true"
          overlayClassName="!bg-black/30 !backdrop-blur-none"
          className="!h-[70dvh] overflow-hidden !rounded-t-3xl !bg-background !p-0 before:!hidden data-[vaul-drawer-direction=bottom]:!max-h-[85dvh] [&_[data-slot=drawer-handle]>div]:!w-8 [&_[data-slot=drawer-handle]>div]:!h-1 [&_[data-slot=drawer-handle]>div]:!bg-border"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            // A turn that ended while the sheet was open swaps the live card for the collapsed one.
            const returnTarget = triggerRef.current ?? cardRef.current?.querySelector<HTMLElement>("button");
            returnTarget?.focus({ preventScroll: true });
            if (scrollPosition.current) scrollPosition.current.element.scrollTop = scrollPosition.current.top;
          }}
        >
          <DrawerHeader className="relative shrink-0 !px-5 !pb-5 !pt-1 text-center">
            <DrawerClose asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Close activity summary"
                className="absolute left-4 top-0 !size-11 !rounded-full !bg-muted/40"
              >
                <X className="size-5" />
              </Button>
            </DrawerClose>
            <DrawerTitle className="!text-base !font-semibold !leading-9">Summary</DrawerTitle>
            <DrawerDescription className="sr-only">
              Activity history with expandable tool inputs and results.
            </DrawerDescription>
          </DrawerHeader>
          <div
            data-testid="activity-summary-scroll"
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-[calc(var(--app-inset-bottom)+2rem)]"
          >
            <ol aria-label="Activity history" className="m-0 list-none p-0">
              {newestFirstActivity(entries).map((entry) => (
                <ActivityTimelineRow key={entry.id} entry={entry} renderEnvelope={renderEnvelope} />
              ))}
            </ol>
          </div>
        </DrawerContent>
      </Drawer>
      {runList}
    </>
  );
}

const activityCardVariants = cva("my-2 min-w-0 overflow-hidden border border-border", {
  variants: {
    live: {
      true: "rounded-2xl bg-muted/30",
      false: "rounded-full bg-background data-[state=open]:rounded-2xl",
    },
  },
});

const stepMarkerVariants = cva("relative z-10 shrink-0 rounded-full", {
  variants: {
    current: {
      true: "size-3 border-4 border-info bg-background",
      false: "size-2 bg-muted-foreground/70",
    },
  },
});

const stepConnectorVariants = cva(
  "relative flex w-6 justify-center pt-1.5 after:absolute after:bottom-0 after:top-5 after:w-px group-last/step:after:hidden",
  {
    variants: {
      current: {
        true: "after:bg-info/40",
        false: "after:bg-border",
      },
    },
  },
);

/** Inline step of the reasoning card: label plus the reasoning gist or tool detail, no tool output. Only a step still running is current. */
export function ActivityStepRow({ entry }: { entry: MobileActivityEntry }) {
  const description = mobileActivityReasoningGist(entry) ?? mobileActivityDetail(entry);
  const current = entry.status === "running";
  const payload = entry.envelopes[0]?.content;
  const connectedApp =
    payload?.type === "tool_use" ? describeConnectedAppTool(payload.toolName, payload.input)?.app : null;
  const mark = personalConnectionOfEntry(entry.envelopes);
  return (
    <li
      data-activity-kind={entry.kind}
      data-activity-current={current}
      className="group/step relative grid grid-cols-[auto_minmax(0,1fr)] gap-2 pb-5 last:pb-3"
    >
      <div className={stepConnectorVariants({ current })}>
        {connectedApp ? (
          // Like the desktop rows, an app step shows its app's logo in place of the marker dot.
          <PersonalConnectionRing mark={mark} appName={connectedApp.name} className="relative z-10 -mt-0.5 self-start">
            <AppLogo
              name={connectedApp.name}
              logoUrl={connectedApp.logoUrl}
              size="xs"
              className={cn(!mark && "relative z-10 -mt-0.5", current && "motion-safe:animate-pulse")}
            />
          </PersonalConnectionRing>
        ) : mark ? (
          // A step that ran with the author's own key or token wears the ring on the rail.
          <PersonalConnectionRing mark={mark} appName={entry.label} className="relative z-10 -mt-0.5 self-start">
            <PersonalConnectionIcon kind={mark.kind} />
          </PersonalConnectionRing>
        ) : (
          <span aria-hidden="true" className={stepMarkerVariants({ current })} />
        )}
      </div>
      <div className="min-w-0">
        <p className="m-0 text-sm font-medium text-foreground">{entry.label}</p>
        {description ? (
          <p className="m-0 mt-0.5 line-clamp-3 break-words text-sm leading-snug text-muted-foreground">
            {description}
          </p>
        ) : null}
      </div>
    </li>
  );
}

function ActivityTimelineRow({
  entry,
  renderEnvelope,
}: {
  entry: MobileActivityEntry;
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactNode;
}) {
  const expandable = entry.envelopes.some((envelope) => envelope.content.type === "tool_use");
  const detail = mobileActivityDetail(entry);
  const clock = Number.isFinite(Date.parse(entry.createdAt)) ? formatLocalClock(Date.parse(entry.createdAt)) : null;
  const heading = (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <span className="text-sm font-semibold text-foreground">{entry.label}</span>
      {clock ? (
        <time dateTime={entry.createdAt} className="text-xs text-muted-foreground">
          {clock}
        </time>
      ) : null}
      <ActivityStatus status={entry.status} />
    </div>
  );
  return (
    <li
      data-activity-kind={entry.kind}
      className="group/timeline relative grid grid-cols-[1.5rem_minmax(0,1fr)] gap-3 pb-6 last:pb-0"
    >
      <div className="relative flex justify-center pt-1 text-muted-foreground after:absolute after:bottom-0 after:top-8 after:w-px after:bg-border group-last/timeline:after:hidden">
        <ActivityTypeIcon entry={entry} />
      </div>
      {expandable ? (
        <Collapsible className="min-w-0">
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              className="group/activity !h-auto min-h-11 w-full min-w-0 justify-start whitespace-normal !p-0 text-left hover:!bg-transparent aria-expanded:!bg-transparent"
            >
              <div className="min-w-0 flex-1">
                {heading}
                {detail ? (
                  <p className="mt-1 truncate rounded-md bg-muted/60 px-2 py-1 font-mono text-xs font-normal text-muted-foreground">
                    {detail}
                  </p>
                ) : null}
              </div>
              <ChevronRight
                aria-hidden="true"
                className="ml-2 size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]/activity:rotate-90"
              />
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="mt-2 min-w-0 space-y-3 rounded-xl border border-border bg-muted/20 p-3">
              {entry.envelopes.map((envelope) => (
                <div key={envelope.id} className="min-w-0">
                  {renderEnvelope(envelope)}
                </div>
              ))}
            </div>
          </CollapsibleContent>
        </Collapsible>
      ) : (
        <div className="min-w-0">
          {heading}
          {detail ? (
            <p className="mt-1 text-sm text-muted-foreground">{detail}</p>
          ) : (
            <div className="mt-1 text-sm text-muted-foreground">
              {entry.envelopes.map((envelope) => (
                <div key={envelope.id}>{renderEnvelope(envelope)}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </li>
  );
}
