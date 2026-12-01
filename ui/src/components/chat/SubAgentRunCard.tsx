import { cva } from "class-variance-authority";
import { type ReactElement, type ReactNode, useContext, useMemo, useState } from "react";
import type { AgentEventEnvelope } from "../../api/agent-session";
import { useSecondClock } from "../../hooks/use-second-clock";
import { AGENT_PROVIDER_LOGOS, AGENT_PROVIDER_NAMES } from "../../lib/agent-provider-logos";
import { formatDuration } from "../../lib/agent-session-timeline";
import { buildSubAgentRuns, type SubAgentRun } from "../../lib/sub-agent-runs";
import { subAgentTeaser } from "../../lib/sub-agent-teaser";
import { ChevronDownIcon, ChevronRightIcon, SparklesIcon } from "../icons";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui";
import { SubAgentResult } from "./SubAgentResult";
import { InstalledAppNamesContext, toolTitle } from "./ToolUseCard";

const STATUS_LABELS = {
  running: "Running",
  completed: "Done",
  failed: "Failed",
  stopped: "Stopped",
} as const satisfies Record<SubAgentRun["status"], string>;

const statusVariants = cva("inline-flex items-center gap-1 text-xs font-medium", {
  variants: {
    status: {
      running: "text-running",
      completed: "text-success",
      failed: "text-error",
      stopped: "text-muted-foreground",
    },
  },
});

/** A 2px edge colour for scanning a stack of cards; the status text stays the real signal. */
const cardVariants = cva("rounded-md border border-l-2 border-border bg-card", {
  variants: {
    status: {
      running: "border-l-running",
      completed: "border-l-success",
      failed: "border-l-error",
      stopped: "border-l-border",
    },
  },
});

/** The one line under the header. Never `block` with `line-clamp-*`: Tailwind 4 emits `.block` last and cancels the clamp. */
const teaserVariants = cva("mt-1 text-sm break-words", {
  variants: {
    kind: {
      answer: "line-clamp-2 text-muted-foreground",
      failure: "line-clamp-2 text-error",
      step: "block truncate text-muted-foreground",
    },
  },
});

function useElapsedLabel(run: SubAgentRun): string | null {
  const running = run.status === "running";
  const nowMs = useSecondClock(running);
  if (run.startedAtMs === null) return null;
  const endMs = running ? nowMs : run.endedAtMs;
  return endMs === null ? null : formatDuration(endMs - run.startedAtMs);
}

/**
 * A `run_agent` child inside its parent's activity stream: who ran (provider
 * mark, name, model), its live status and elapsed time, and — on expand — every
 * step it streamed, its final reply last.
 */
export function SubAgentRunCard({
  run: reportedRun,
  renderEnvelope,
  turnEnded = false,
}: {
  run: SubAgentRun;
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactNode;
  /** The parent turn is over; a child that never reported its end reads as stopped, not running forever. */
  turnEnded?: boolean;
}): ReactElement {
  const run = settledRun(reportedRun, turnEnded);
  const [open, setOpen] = useState(false);
  const [stepsOpen, setStepsOpen] = useState(false);
  const elapsed = useElapsedLabel(run);
  const ChevronIcon = open ? ChevronDownIcon : ChevronRightIcon;
  // A provider this build does not know (a newer worker's event) gets a neutral mark, not a broken image.
  const logo: string | undefined = Object.hasOwn(AGENT_PROVIDER_LOGOS, run.provider)
    ? AGENT_PROVIDER_LOGOS[run.provider as keyof typeof AGENT_PROVIDER_LOGOS]
    : undefined;
  const stepCount = run.steps.filter((envelope) => envelope.content.type === "tool_use").length;
  // A child still working has no reply yet: whatever it last said is narration, and stays in its steps.
  const reply = run.status === "running" ? null : run.finalEnvelope;
  const answer = reply ? run.finalAnswer : null;
  const teaser = useMemo(() => (answer ? subAgentTeaser(answer) : null), [answer]);
  const appNames = useContext(InstalledAppNamesContext);
  const preview = collapsedPreview(run, teaser?.text ?? null, appNames);
  // The reply is drawn once, as the Result; the log below it holds everything else the child did.
  const logEnvelopes = reply ? run.steps.filter((envelope) => envelope !== reply) : run.steps;
  const logCount = stepCount || logEnvelopes.length;
  // Built only when a row is on screen: a collapsed card, or a closed nested log, must not run the step renderers
  // (a running card re-renders every second).
  const showLogRows = open && (!reply || stepsOpen);
  const logRows = showLogRows
    ? logEnvelopes.map((envelope) => (
        <div key={envelope.id} className="min-w-0">
          {renderEnvelope(envelope)}
        </div>
      ))
    : null;
  const logLabel = `${logCount} ${logCount === 1 ? "step" : "steps"}`;

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className={cardVariants({ status: run.status })}
      data-testid="sub-agent-run-card"
      data-status={run.status}
    >
      <CollapsibleTrigger className="flex min-h-11 w-full items-start gap-2 rounded-md px-3 py-2 text-left transition-colors hover:bg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-background">
          {logo ? (
            <img
              src={logo}
              alt={`${AGENT_PROVIDER_NAMES[run.provider as keyof typeof AGENT_PROVIDER_NAMES] ?? run.agentName} logo`}
              className="size-full object-contain p-1"
            />
          ) : (
            <span
              className="inline-flex text-muted-foreground"
              role="img"
              aria-label={`${run.agentName} logo`}
              data-testid="sub-agent-fallback-logo"
            >
              <SparklesIcon className="size-4" />
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <span className="font-medium text-foreground">{run.agentName}</span>
            {run.modelLabel ? <span className="text-muted-foreground">{run.modelLabel}</span> : null}
            <span className={statusVariants({ status: run.status })}>
              {run.status === "running" ? (
                <span className="size-1.5 animate-pulse rounded-full bg-current" aria-hidden="true" />
              ) : null}
              {STATUS_LABELS[run.status]}
            </span>
            {elapsed ? <span className="text-xs text-muted-foreground tabular-nums">{elapsed}</span> : null}
          </span>
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
            Sub-agent{stepCount > 0 ? ` · ${stepCount} ${stepCount === 1 ? "step" : "steps"}` : ""}
          </span>
          {!open && preview ? (
            // No `block` here: it would override the clamp's `-webkit-box` and show the whole text.
            <span className={teaserVariants({ kind: preview.kind })} data-testid="sub-agent-teaser">
              {preview.text}
              {teaser?.truncated && preview.kind === "answer" ? (
                <span className="sr-only"> (summary, truncated; expand for the full result)</span>
              ) : null}
            </span>
          ) : null}
        </span>
        <ChevronIcon className="mt-1 size-3.5 shrink-0 text-muted-foreground" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="space-y-3 border-t border-border px-3 py-3" data-testid="sub-agent-run-steps">
          {open && run.status === "failed" && run.failureCause ? (
            <p className="text-sm break-words text-error" data-testid="sub-agent-failure">
              {run.failureCause}
            </p>
          ) : null}
          {open && reply && answer ? (
            <SubAgentResult key={reply.id} answer={answer} envelope={reply} renderEnvelope={renderEnvelope} />
          ) : null}
          {open && logEnvelopes.length > 0 ? (
            reply ? (
              <Collapsible open={stepsOpen} onOpenChange={setStepsOpen} data-testid="sub-agent-log">
                <CollapsibleTrigger className="flex min-h-11 w-full items-center gap-1.5 rounded-md px-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  {stepsOpen ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
                  {logLabel}
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <div className="space-y-3 pt-1">{logRows}</div>
                </CollapsibleContent>
              </Collapsible>
            ) : (
              // No reply to lead with (still running, or it never answered): the steps are the content.
              <div className="space-y-3" data-testid="sub-agent-log">
                {logRows}
              </div>
            )
          ) : null}
          {open && run.steps.length === 0 ? <p className="text-sm text-muted-foreground">No steps yet.</p> : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

interface CollapsedPreview {
  /** `answer`: the reply's lead; `failure`: why it failed; `step`: what it is doing or did last. */
  kind: "answer" | "failure" | "step";
  text: string;
}

/**
 * The one line of text a collapsed card carries under its header. A failure
 * says why before anything else; a reply gives its lead; a child with no reply
 * yet (running, or stopped early) shows its latest step.
 */
function collapsedPreview(
  run: SubAgentRun,
  answerLead: string | null,
  appNames: ReadonlyMap<string, string> | undefined,
): CollapsedPreview | null {
  if (run.status === "failed" && run.failureCause) return { kind: "failure", text: run.failureCause };
  if (answerLead) return { kind: "answer", text: answerLead };
  for (let index = run.steps.length - 1; index >= 0; index -= 1) {
    const content = run.steps[index]?.content;
    if (content?.type === "tool_use")
      return { kind: "step", text: toolTitle(content.toolName, content.input, appNames) };
  }
  return null;
}

function settledRun(run: SubAgentRun, turnEnded: boolean): SubAgentRun {
  if (!turnEnded || run.status !== "running") return run;
  const lastStepAtMs = Date.parse(run.steps.at(-1)?.createdAt ?? "");
  return { ...run, status: "stopped", endedAtMs: Number.isFinite(lastStepAtMs) ? lastStepAtMs : run.startedAtMs };
}

/** What a run shows, for memoized parents that re-render only when this changes. */
export function subAgentRunsRevision(runs: readonly SubAgentRun[]): string {
  return runs
    .map((run) => `${run.subagentId}:${run.status}:${run.steps.length}:${run.steps.at(-1)?.id ?? ""}`)
    .join("|");
}

/** Every envelope of the given runs, so a summary that lists them as cards can leave them out. */
export function withoutSubAgentRuns(
  envelopes: readonly AgentEventEnvelope[],
  runs: readonly SubAgentRun[],
): readonly AgentEventEnvelope[] {
  if (runs.length === 0) return envelopes;
  const ids = new Set(runs.flatMap((run) => run.envelopes.map((envelope) => envelope.id)));
  return envelopes.filter((envelope) => !ids.has(envelope.id));
}

/** A turn's `run_agent` children as a stack of cards, for summaries that draw them apart from their rows. */
export function SubAgentRunList({
  runs,
  renderEnvelope,
  turnEnded = false,
  className,
}: {
  runs: readonly SubAgentRun[];
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactNode;
  turnEnded?: boolean;
  className?: string;
}): ReactElement | null {
  if (runs.length === 0) return null;
  return (
    <div className={className ?? "min-w-0 space-y-2"} data-testid="sub-agent-run-list">
      {runs.map((run) => (
        <SubAgentRunCard key={run.subagentId} run={run} renderEnvelope={renderEnvelope} turnEnded={turnEnded} />
      ))}
    </div>
  );
}

/**
 * Render an activity stream with each `run_agent` child folded into one card,
 * placed where the child started; every other envelope renders as before.
 */
export function renderWithSubAgentRuns(
  envelopes: readonly AgentEventEnvelope[],
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactElement | null,
  turnEnded = false,
): (ReactElement | null)[] {
  const runs = buildSubAgentRuns(envelopes);
  if (runs.length === 0) return envelopes.map(renderEnvelope);
  const runByEnvelope = new Map<AgentEventEnvelope, SubAgentRun>();
  for (const run of runs) for (const envelope of run.envelopes) runByEnvelope.set(envelope, run);
  const placed = new Set<SubAgentRun>();
  const out: (ReactElement | null)[] = [];
  for (const envelope of envelopes) {
    const run = runByEnvelope.get(envelope);
    if (!run) {
      out.push(renderEnvelope(envelope));
      continue;
    }
    if (placed.has(run)) continue;
    placed.add(run);
    out.push(
      <SubAgentRunCard
        key={`sub-agent:${run.subagentId}`}
        run={run}
        renderEnvelope={renderEnvelope}
        turnEnded={turnEnded}
      />,
    );
  }
  return out;
}
