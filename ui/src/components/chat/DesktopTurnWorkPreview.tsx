import { cva } from "class-variance-authority";
import { ChevronRight, ChevronUp, FileText, Maximize2, Minimize2, X } from "lucide-react";
import { type ComponentProps, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentEventEnvelope, AgentSessionStatus } from "../../api/agent-session";
import type { AgentPlan } from "../../lib/agent-task-plan";
import { buildMobileActivityEntries } from "../../lib/mobile-tool-activity";
import { cn } from "../../lib/utils";
import { Button } from "../ui";
import { useDesktopSummaryDock } from "./DesktopReasoningWorkspace";
import { DesktopSummaryTimeline } from "./DesktopSummaryTimeline";
import { LIVE_ACTIVITY_TRIGGER_OVERLAY, LiveActivityCard } from "./LiveActivityCard";
import { RunningStatus } from "./RunningStatus";
import { SubAgentRunList, withoutSubAgentRuns } from "./SubAgentRunCard";
import { TurnWorkPreview } from "./TurnWorkPreview";

type Props = ComponentProps<typeof TurnWorkPreview> & {
  activityEnvelopes: readonly AgentEventEnvelope[];
  activitySessionStatus: AgentSessionStatus | null;
  afterAssistantMessage?: boolean;
  /** The running turn's plan, shown as progress on the card. */
  livePlan?: AgentPlan | null;
  /** The running turn's model, for agent logos on the card. */
  liveModel?: string | undefined;
};

const workPreviewSectionVariants = cva("w-full py-3", {
  variants: {
    // Tuck the control under an introductory assistant reply instead of a full row gap.
    afterAssistantMessage: { true: "-mt-4.5", false: "" },
  },
});

/** Desktop presentation of the existing Work Preview. All other states keep their original renderer. */
export function DesktopTurnWorkPreview({
  activityEnvelopes,
  activitySessionStatus,
  afterAssistantMessage = false,
  livePlan = null,
  liveModel,
  ...props
}: Props) {
  const dock = useDesktopSummaryDock();
  const { preview, renderEnvelope } = props;
  const headingRef = useRef<HTMLHeadingElement>(null);
  const fallbackStartedAt = useRef(Date.now());
  const active = !!dock && preview.live && dock.activePreviewId === preview.id;
  const open = active && dock.open;
  const [nowMs, setNowMs] = useState(() => Date.now());
  const backgroundWork = preview.reportedBackgroundWork;
  const entries = useMemo(
    () =>
      open
        ? buildMobileActivityEntries(activityEnvelopes, activitySessionStatus, backgroundWork, nowMs).filter(
            (entry) => entry.kind !== "generating",
          )
        : [],
    [open, activityEnvelopes, activitySessionStatus, backgroundWork, nowMs],
  );
  // Keep the "No completion reported · N min" ages in the open Summary current.
  const ticking = open && backgroundWork.activeTasks.length > 0;
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  const registerControl = dock?.registerControl;
  useEffect(() => {
    if (active && registerControl) return registerControl(preview.id);
  }, [active, preview.id, registerControl]);
  useEffect(() => {
    if (open && dock?.target) headingRef.current?.focus({ preventScroll: true });
  }, [open, dock?.target]);
  // run_agent children get their own cards below; the live card keeps to the root agent's work.
  const liveCardEnvelopes = useMemo(
    () => withoutSubAgentRuns(activityEnvelopes, preview.subAgentRuns),
    [activityEnvelopes, preview.subAgentRuns],
  );
  if (!active) return <TurnWorkPreview {...props} />;
  return (
    <section
      aria-label="Agent work preview"
      data-work-preview-id={preview.id}
      className={workPreviewSectionVariants({ afterAssistantMessage })}
    >
      {/* The card lists this turn's agents, background work included, so it replaces the separate notice. */}
      <div className="rounded-2xl border border-border bg-muted/30" data-testid="desktop-reasoning-control">
        <LiveActivityCard
          envelopes={liveCardEnvelopes}
          plan={livePlan}
          compacting={activitySessionStatus === "compacting"}
          turnModel={liveModel}
          header={(now) => (
            <div className="flex min-h-8 w-full min-w-0 items-center gap-3">
              {now}
              <div className="shrink-0 motion-reduce:[&_[role=status]>svg]:animate-none">
                <RunningStatus
                  startedAtMs={preview.startedAtMs ?? fallbackStartedAt.current}
                  label={dock.runningLabel}
                />
              </div>
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={open}
                aria-controls={dock.panelId}
                className={cn(
                  LIVE_ACTIVITY_TRIGGER_OVERLAY,
                  "focus-visible:ring-0 active:translate-none! active:scale-none",
                )}
                onClick={(event) => dock.toggle(event.currentTarget)}
              >
                <FileText aria-hidden />
                {open ? "Hide Summary" : "View Summary"}
                {open ? <ChevronUp aria-hidden /> : <ChevronRight aria-hidden />}
              </Button>
            </div>
          )}
        />
      </div>
      <SubAgentRunList runs={preview.subAgentRuns} renderEnvelope={renderEnvelope} className="mt-2 min-w-0 space-y-2" />
      {open && dock.target
        ? createPortal(
            <aside
              id={dock.panelId}
              aria-labelledby={`${dock.panelId}-title`}
              className="flex h-full min-h-0 flex-col"
              onPointerDown={(event) => event.stopPropagation()}
              onTouchStart={(event) => event.stopPropagation()}
              onWheel={(event) => event.stopPropagation()}
              onKeyDown={(event) => {
                // Only Escape belongs to the panel; every other key still reaches app shortcuts.
                if (event.key !== "Escape" || event.defaultPrevented) return;
                event.stopPropagation();
                event.preventDefault();
                dock.close();
              }}
            >
              <header className="flex h-20 shrink-0 items-center gap-3 px-5">
                <Button variant="ghost" size="icon-sm" aria-label="Close Summary" onClick={dock.close}>
                  <X className="size-4" />
                </Button>
                <h2
                  ref={headingRef}
                  tabIndex={-1}
                  id={`${dock.panelId}-title`}
                  className="text-base font-semibold outline-none"
                >
                  Summary
                </h2>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="ml-auto"
                  aria-label="Expand Summary"
                  aria-pressed={dock.expanded}
                  onClick={dock.toggleExpanded}
                >
                  {dock.expanded ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
                </Button>
              </header>
              <section
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-6"
                data-testid="desktop-summary-scroll"
                // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users must be able to scroll this independent region.
                tabIndex={0}
                aria-label="Scrollable activity history"
              >
                <DesktopSummaryTimeline entries={entries} renderEnvelope={renderEnvelope} />
              </section>
            </aside>,
            dock.target,
          )
        : null}
    </section>
  );
}
