import { type ComponentType, memo, type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentEventEnvelope } from "../../api/agent-session";
import { useAppDirectoryRevision } from "../../hooks/use-app-identities";
import { formatDuration } from "../../lib/agent-session-timeline";
import { isPlanningToolName } from "../../lib/agent-task-plan";
import {
  CHAT_READING_ANCHOR_DATA_ATTRIBUTE,
  dispatchChatWorkPreviewLayoutWillChange,
} from "../../lib/chat-tail-follow";
import { personalAppToolkits, usedAppToolkits } from "../../lib/connected-app-tools";
import { collapsedPersonalMark, personalConnectionLabel } from "../../lib/personal-connection";
import type {
  RoutineWorkCategory,
  TurnWorkPreview as TurnWorkPreviewModel,
  WorkPreviewAnnouncement,
  WorkPreviewStatus,
} from "../../lib/turn-work-preview";
import { ChevronDownIcon, ChevronRightIcon, ExclamationTriangleIcon } from "../icons";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui";
import { PersonalConnectionIcon } from "./PersonalConnectionIcon";
import { personalConnectionRingVariants } from "./PersonalConnectionRing";
import { ReportedBackgroundWork } from "./ReportedBackgroundWork";
import { SubAgentRunCard, subAgentRunsRevision } from "./SubAgentRunCard";
import { ThinkingBlock, type ThinkingContentRendererProps } from "./ThinkingBlock";
import { UsedAppIcons } from "./UsedAppIcons";

export type WorkPreviewContentRendererProps = ThinkingContentRendererProps;

interface TurnWorkPreviewProps {
  preview: TurnWorkPreviewModel;
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactElement | null;
  ContentRenderer: ComponentType<WorkPreviewContentRendererProps>;
  onFileClick: ((path: string) => void) | undefined;
  showReportedBackgroundWork?: boolean;
}

export const WORK_PREVIEW_INITIAL_DETAIL_ROWS = 24;
export const WORK_PREVIEW_MAX_DETAIL_ROWS = 400;
export const WORK_PREVIEW_CONSEQUENTIAL_PAGE_ROWS = 24;
export const WORK_PREVIEW_DISCLOSURE_LABEL = "Behind the scenes";

export const TurnWorkPreview = memo(function TurnWorkPreview({
  preview,
  renderEnvelope,
  ContentRenderer,
  onFileClick,
  showReportedBackgroundWork = true,
}: TurnWorkPreviewProps): ReactElement {
  // Layout-change events dispatch from the section (they bubble), so scroll
  // anchoring works even while the disclosure trigger is not mounted.
  const layoutAnchorRef = useRef<HTMLElement | null>(null);
  // Only the user opens or closes the disclosure; the turn completing keeps it as they left it.
  const [open, setOpen] = useState(false);
  const signalLayoutChange = useCallback(() => {
    if (layoutAnchorRef.current) dispatchChatWorkPreviewLayoutWillChange(layoutAnchorRef.current);
  }, []);
  const coalesced = useFrameCoalescedPreview(preview, renderEnvelope, (previous, next) => {
    if (previous.status !== "completed" && next.status === "completed") signalLayoutChange();
  });
  const visiblePreview = coalesced.preview;
  const rawRenderEnvelope = coalesced.renderEnvelope;
  const [showAllRoutine, setShowAllRoutine] = useState(false);
  const completed = visiblePreview.status === "completed";
  const turnEnded = completed || visiblePreview.status === "stopped" || visiblePreview.status === "interrupted";
  // Each run_agent child is one card, drawn where its first lifecycle row sits.
  const runByAnchorId = useMemo(() => subAgentRunAnchors(visiblePreview.subAgentRuns), [visiblePreview.subAgentRuns]);
  const visibleRenderEnvelope = useCallback(
    (envelope: AgentEventEnvelope): ReactElement | null => {
      const run = runByAnchorId.get(envelope.id);
      return run ? (
        <SubAgentRunCard run={run} renderEnvelope={rawRenderEnvelope} turnEnded={turnEnded} />
      ) : (
        rawRenderEnvelope(envelope)
      );
    },
    [runByAnchorId, rawRenderEnvelope, turnEnded],
  );
  const isRunAnchor = (envelope: AgentEventEnvelope) => runByAnchorId.has(envelope.id);
  const historyPlanEnvelopes = completed ? visiblePreview.consequentialEnvelopes.filter(isPlanningEnvelope) : [];
  // A file card is the turn's deliverable — the row the user clicks to open
  // what the agent just made. A running turn already shows it in the main flow;
  // folding it into the disclosure the moment the turn finished took it away at
  // exactly the point the user came looking for it. It stays out here instead.
  // A sub-agent's card carries its reply, so it stays in view after the turn the same way.
  const historyFileWriteEnvelopes = completed
    ? visiblePreview.consequentialEnvelopes.filter((envelope) => isFileWriteEnvelope(envelope) || isRunAnchor(envelope))
    : [];
  const disclosureConsequentialEnvelopes = completed
    ? visiblePreview.consequentialEnvelopes.filter(
        (envelope) => !isPlanningEnvelope(envelope) && !isFileWriteEnvelope(envelope) && !isRunAnchor(envelope),
      )
    : [];
  const ChevronIcon = open ? ChevronDownIcon : ChevronRightIcon;
  const durationLabel = visiblePreview.durationMs === null ? null : formatDuration(visiblePreview.durationMs);
  const routineRows = useMemo(
    () =>
      visiblePreview.routineGroups.flatMap((group) =>
        group.envelopes.map((envelope) => ({ category: group.category, envelope })),
      ),
    [visiblePreview.routineGroups],
  );
  const boundedRoutineRows = routineRows.slice(0, WORK_PREVIEW_MAX_DETAIL_ROWS);
  const visibleRoutineRows = showAllRoutine
    ? boundedRoutineRows
    : boundedRoutineRows.slice(0, WORK_PREVIEW_INITIAL_DETAIL_ROWS);
  const hiddenRoutineCount = routineRows.length - visibleRoutineRows.length;
  const routineCountByCategory = useMemo(
    () => new Map(visiblePreview.routineGroups.map((group) => [group.category, group.count])),
    [visiblePreview.routineGroups],
  );

  const appDirectoryRevision = useAppDirectoryRevision();
  // The collapsed row shows the logos of the apps the turn used, as its summary names them.
  // biome-ignore lint/correctness/useExhaustiveDependencies: appDirectoryRevision keys the shared app directory the derivation reads
  const usedApps = useMemo(
    () => (completed ? usedAppToolkits(visiblePreview.consequentialEnvelopes) : []),
    [completed, visiblePreview.consequentialEnvelopes, appDirectoryRevision],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: appDirectoryRevision keys the shared app directory the derivation reads
  const personalApps = useMemo(
    () => personalAppToolkits(visiblePreview.consequentialEnvelopes),
    [visiblePreview.consequentialEnvelopes, appDirectoryRevision],
  );
  // A step that ran with the author's own key or GitHub token shows it on the collapsed row too.
  const personalMark = useMemo(
    () =>
      collapsedPersonalMark(
        visiblePreview.consequentialEnvelopes,
        usedApps.some((toolkit) => personalApps.has(toolkit)),
      ),
    [visiblePreview.consequentialEnvelopes, usedApps, personalApps],
  );
  const disclosureLabel = completed
    ? [WORK_PREVIEW_DISCLOSURE_LABEL, durationLabel, visiblePreview.summaryText].filter(Boolean).join(" · ")
    : WORK_PREVIEW_DISCLOSURE_LABEL;
  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      signalLayoutChange();
      setOpen(nextOpen);
    },
    [signalLayoutChange],
  );

  // A live turn with nothing gathered yet has nothing to disclose — hide the
  // row instead of opening onto "No routine activity to show".
  const showDisclosure = completed || routineRows.length > 0;

  return (
    <section
      ref={layoutAnchorRef}
      data-work-preview-id={visiblePreview.id}
      className="min-w-0 max-w-prose py-1 text-studio-chat-body"
      aria-label="Agent work preview"
    >
      {!completed ? (
        <>
          {visiblePreview.status !== "working" && visiblePreview.status !== "attention" ? (
            <div
              {...readingAnchorProps(`${visiblePreview.id}:status`)}
              className="flex min-w-0 items-center gap-2 text-studio-chat-title font-medium text-foreground"
            >
              <WorkStatusMark status={visiblePreview.status} />
              <span>{statusLabel(visiblePreview.status)}</span>
            </div>
          ) : null}
          {visiblePreview.narration ? (
            <div {...readingAnchorProps(`${visiblePreview.id}:narration`)}>
              <ThinkingBlock
                text={visiblePreview.narration.text}
                sessionId={visiblePreview.sessionId}
                onFileClick={onFileClick}
                ContentRenderer={ContentRenderer}
              />
            </div>
          ) : null}
          {visiblePreview.status !== "attention" ? (
            <p
              {...readingAnchorProps(`${visiblePreview.id}:summary`)}
              className="mt-1 break-words text-studio-chat-ui text-muted-foreground"
            >
              {visiblePreview.summaryText}
            </p>
          ) : null}
        </>
      ) : null}

      {showReportedBackgroundWork ? <ReportedBackgroundWork work={visiblePreview.reportedBackgroundWork} /> : null}

      {showDisclosure ? (
        <Collapsible open={open} onOpenChange={handleOpenChange} className={completed ? "" : "mt-1"}>
          <CollapsibleTrigger
            {...readingAnchorProps(`${visiblePreview.id}:details-trigger`)}
            className="flex min-h-11 w-full min-w-0 items-center gap-1.5 rounded-md py-2 text-left text-studio-chat-ui font-medium text-muted-foreground transition-colors hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
          >
            <ChevronIcon className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate">{disclosureLabel}</span>
            <UsedAppIcons toolkits={usedApps} personal={personalApps} decorative className="ml-0.5" />
            {personalMark ? (
              // Inside the disclosure button: drawn only; the step rows below explain it on hover and tap.
              <span data-personal-connection-summary className={personalConnectionRingVariants({ className: "ml-1" })}>
                <PersonalConnectionIcon kind={personalMark.kind} />
                <span className="sr-only">{personalConnectionLabel(personalMark)}</span>
              </span>
            ) : null}
          </CollapsibleTrigger>
          <CollapsibleContent className="motion-reduce:transition-none">
            {open ? (
              <div className="min-w-0 space-y-3 pb-2 pl-5">
                {completed && visiblePreview.narration ? (
                  <div {...readingAnchorProps(`${visiblePreview.id}:narration`)}>
                    <ThinkingBlock
                      text={visiblePreview.narration.text}
                      sessionId={visiblePreview.sessionId}
                      onFileClick={onFileClick}
                      ContentRenderer={ContentRenderer}
                    />
                  </div>
                ) : null}
                {visibleRoutineRows.length > 0 ? (
                  <div className="min-w-0 space-y-3">
                    {groupVisibleRoutineRows(visibleRoutineRows).map((group) => (
                      <div key={group.category} className="min-w-0 space-y-2">
                        <div
                          {...readingAnchorProps(`${visiblePreview.id}:routine:${group.category}:heading`)}
                          className="text-studio-chat-ui font-medium text-text-muted"
                        >
                          {routineCategoryLabel(group.category)} ·{" "}
                          {formatRoutineDetailCount(
                            group.envelopes.length,
                            routineCountByCategory.get(group.category) ?? group.envelopes.length,
                          )}
                        </div>
                        {group.envelopes.map((envelope) => (
                          <div
                            key={envelope.id}
                            {...readingAnchorProps(`${visiblePreview.id}:envelope:${envelope.id}`)}
                            className="min-w-0"
                          >
                            {visibleRenderEnvelope(envelope)}
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                ) : disclosureConsequentialEnvelopes.length === 0 ? (
                  <p
                    {...readingAnchorProps(`${visiblePreview.id}:routine:empty`)}
                    className="text-studio-chat-ui text-text-muted"
                  >
                    No routine activity to show.
                  </p>
                ) : null}
                {hiddenRoutineCount > 0 ? (
                  <button
                    type="button"
                    {...readingAnchorProps(`${visiblePreview.id}:routine:toggle`)}
                    className="min-h-11 rounded-md py-2 text-studio-chat-ui font-medium text-foreground hover:text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setShowAllRoutine((value) => !value)}
                  >
                    {showAllRoutine
                      ? "Show fewer activities"
                      : `Show ${Math.min(hiddenRoutineCount, WORK_PREVIEW_MAX_DETAIL_ROWS - visibleRoutineRows.length)} more activities`}
                  </button>
                ) : null}
                {routineRows.length > WORK_PREVIEW_MAX_DETAIL_ROWS ? (
                  <p
                    {...readingAnchorProps(`${visiblePreview.id}:routine:bounded-summary`)}
                    className="text-studio-chat-ui text-text-muted"
                  >
                    {routineRows.length - WORK_PREVIEW_MAX_DETAIL_ROWS} additional routine activities are summarized
                    above.
                  </p>
                ) : null}
                {completed && disclosureConsequentialEnvelopes.length > 0 ? (
                  <ConsequentialActivityRows
                    previewId={visiblePreview.id}
                    envelopes={disclosureConsequentialEnvelopes}
                    renderEnvelope={visibleRenderEnvelope}
                  />
                ) : null}
              </div>
            ) : null}
          </CollapsibleContent>
        </Collapsible>
      ) : null}

      {historyPlanEnvelopes.length > 0 ? (
        <div className="min-w-0 space-y-3">
          {historyPlanEnvelopes.map((envelope) => {
            const content = visibleRenderEnvelope(envelope);
            if (!content) return null;
            return (
              <div
                key={envelope.id}
                {...readingAnchorProps(`${visiblePreview.id}:envelope:${envelope.id}`)}
                className="min-w-0"
              >
                {content}
              </div>
            );
          })}
        </div>
      ) : null}

      {historyFileWriteEnvelopes.length > 0 ? (
        <div className="mt-3 min-w-0">
          <ConsequentialActivityRows
            previewId={visiblePreview.id}
            envelopes={historyFileWriteEnvelopes}
            renderEnvelope={visibleRenderEnvelope}
          />
        </div>
      ) : null}

      {!completed && visiblePreview.consequentialEnvelopes.length > 0 ? (
        <ConsequentialActivityRows
          previewId={visiblePreview.id}
          envelopes={visiblePreview.consequentialEnvelopes}
          renderEnvelope={visibleRenderEnvelope}
        />
      ) : null}
    </section>
  );
});

function useFrameCoalescedPreview(
  preview: TurnWorkPreviewModel,
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactElement | null,
  beforeCommit: (previous: TurnWorkPreviewModel, next: TurnWorkPreviewModel) => void,
): {
  preview: TurnWorkPreviewModel;
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactElement | null;
} {
  const [visible, setVisible] = useState(() => ({ preview, renderEnvelope }));
  const visibleSignatureRef = useRef(workPreviewSemanticSignature(preview));
  const visibleRef = useRef(visible);
  const latestRef = useRef({ preview, renderEnvelope });
  const beforeCommitRef = useRef(beforeCommit);
  const frameRef = useRef<number | null>(null);
  latestRef.current = { preview, renderEnvelope };
  beforeCommitRef.current = beforeCommit;
  const nextSignature = workPreviewSemanticSignature(preview);

  useEffect(() => {
    if (nextSignature === visibleSignatureRef.current || frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      const latest = latestRef.current;
      const latestSignature = workPreviewSemanticSignature(latest.preview);
      if (latestSignature === visibleSignatureRef.current) return;
      beforeCommitRef.current(visibleRef.current.preview, latest.preview);
      visibleSignatureRef.current = latestSignature;
      visibleRef.current = latest;
      setVisible(latest);
    });
  }, [nextSignature]);

  useEffect(
    () => () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    },
    [],
  );

  return visible;
}

function workPreviewSemanticSignature(preview: TurnWorkPreviewModel): string {
  return [
    preview.id,
    preview.status,
    preview.narration?.text ?? "",
    preview.narration?.truncated ? "truncated" : "complete",
    preview.summaryText,
    preview.evidenceRevision,
    preview.reportedBackgroundWork.activeTasks.map((task) => `${task.subagentId}:${task.startedAt}`).join("|"),
    preview.reportedBackgroundWork.stoppedAtTurnEnd?.envelope.id ?? "",
    preview.durationMs === null ? "live-duration" : `fixed-duration:${preview.durationMs}`,
    subAgentRunsRevision(preview.subAgentRuns),
  ].join("\u0000");
}

export function WorkPreviewAnnouncer({
  announcement,
  historyReplayActive = false,
}: {
  announcement: WorkPreviewAnnouncement | null;
  historyReplayActive?: boolean;
}): ReactElement {
  const previousStateKeyRef = useRef<string | null>(null);
  const seenBlockingEventsRef = useRef(new Set<string>());
  const [text, setText] = useState("");

  useEffect(() => {
    if (historyReplayActive) {
      previousStateKeyRef.current = announcement?.stateKey ?? null;
      if (announcement?.blockingEventId) seenBlockingEventsRef.current.add(announcement.blockingEventId);
      setText("");
      return;
    }
    if (!announcement) return;
    const parts: string[] = [];
    const stateChanged = announcement.stateKey !== previousStateKeyRef.current;
    if (stateChanged) {
      previousStateKeyRef.current = announcement.stateKey;
      if (announcement.stateText) parts.push(announcement.stateText);
    }
    if (
      announcement.blockingEventId &&
      announcement.blockingText &&
      !seenBlockingEventsRef.current.has(announcement.blockingEventId)
    ) {
      seenBlockingEventsRef.current.add(announcement.blockingEventId);
      parts.push(announcement.blockingText);
    }
    if (parts.length > 0) setText(parts.join(". "));
    else if (stateChanged) setText("");
  }, [announcement, historyReplayActive]);

  return (
    <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {text}
    </div>
  );
}

function WorkStatusMark({ status }: { status: WorkPreviewStatus }): ReactElement {
  if (status === "attention") {
    return <ExclamationTriangleIcon className="size-4 shrink-0 text-warning" aria-hidden="true" />;
  }
  const tone = status === "working" ? "bg-running" : status === "waiting" ? "bg-warning" : "bg-muted-foreground";
  return <span className={`size-2 shrink-0 rounded-full ${tone}`} aria-hidden="true" />;
}

function statusLabel(status: WorkPreviewStatus): string {
  switch (status) {
    case "working":
      return "Working";
    case "waiting":
      return "Waiting for you";
    case "attention":
      return "";
    case "stopped":
      return "Stopped";
    case "interrupted":
      return "Interrupted";
    case "completed":
      return "Completed";
  }
}

function routineCategoryLabel(category: RoutineWorkCategory): string {
  switch (category) {
    case "read":
      return "Reviewed files";
    case "search":
      return "Project searches";
    case "fetch":
      return "References";
    case "glob":
      return "File scans";
  }
}

function formatRoutineDetailCount(visibleCount: number, totalCount: number): string {
  return visibleCount < totalCount ? `${visibleCount} of ${totalCount}` : `${totalCount}`;
}

function ConsequentialActivityRows({
  previewId,
  envelopes,
  renderEnvelope,
}: {
  previewId: string;
  envelopes: readonly AgentEventEnvelope[];
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactElement | null;
}): ReactElement | null {
  const pageCount = Math.max(1, Math.ceil(envelopes.length / WORK_PREVIEW_CONSEQUENTIAL_PAGE_ROWS));
  const [pageFromEnd, setPageFromEnd] = useState(0);
  const boundedPageFromEnd = Math.min(pageFromEnd, pageCount - 1);
  const end = Math.max(0, envelopes.length - boundedPageFromEnd * WORK_PREVIEW_CONSEQUENTIAL_PAGE_ROWS);
  const start = Math.max(0, end - WORK_PREVIEW_CONSEQUENTIAL_PAGE_ROWS);
  const visibleEnvelopes = envelopes.slice(start, end);

  useEffect(() => {
    if (pageFromEnd !== boundedPageFromEnd) setPageFromEnd(boundedPageFromEnd);
  }, [boundedPageFromEnd, pageFromEnd]);

  if (envelopes.length === 0) return null;

  return (
    <div className="min-w-0 space-y-3">
      {envelopes.length > WORK_PREVIEW_CONSEQUENTIAL_PAGE_ROWS ? (
        <p
          {...readingAnchorProps(`${previewId}:consequential:page:${start + 1}-${end}`)}
          className="text-studio-chat-ui text-text-muted"
        >
          Showing activity {start + 1}–{end} of {envelopes.length}
        </p>
      ) : null}
      {visibleEnvelopes.map((envelope) => {
        const content = renderEnvelope(envelope);
        if (!content) return null;
        return (
          <div key={envelope.id} {...readingAnchorProps(`${previewId}:envelope:${envelope.id}`)} className="min-w-0">
            {content}
          </div>
        );
      })}
      {pageCount > 1 ? (
        <div className="flex flex-wrap gap-3">
          {start > 0 ? (
            <button
              type="button"
              {...readingAnchorProps(`${previewId}:consequential:older`)}
              className="min-h-11 rounded-md py-2 text-studio-chat-ui font-medium text-foreground hover:text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setPageFromEnd((value) => Math.min(pageCount - 1, value + 1))}
            >
              Show older activity
            </button>
          ) : null}
          {end < envelopes.length ? (
            <button
              type="button"
              {...readingAnchorProps(`${previewId}:consequential:newer`)}
              className="min-h-11 rounded-md py-2 text-studio-chat-ui font-medium text-foreground hover:text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setPageFromEnd((value) => Math.max(0, value - 1))}
            >
              Show newer activity
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function groupVisibleRoutineRows(
  rows: readonly { category: RoutineWorkCategory; envelope: AgentEventEnvelope }[],
): Array<{ category: RoutineWorkCategory; envelopes: AgentEventEnvelope[] }> {
  const groups = new Map<RoutineWorkCategory, AgentEventEnvelope[]>();
  for (const row of rows) {
    const envelopes = groups.get(row.category) ?? [];
    envelopes.push(row.envelope);
    groups.set(row.category, envelopes);
  }
  return Array.from(groups, ([category, envelopes]) => ({ category, envelopes }));
}

function subAgentRunAnchors(runs: TurnWorkPreviewModel["subAgentRuns"]) {
  const anchors = new Map<string, TurnWorkPreviewModel["subAgentRuns"][number]>();
  for (const run of runs) {
    const anchor = run.envelopes.find((envelope) => envelope.content.type === "sub_agent");
    if (anchor) anchors.set(anchor.id, run);
  }
  return anchors;
}

function isPlanningEnvelope(envelope: AgentEventEnvelope): boolean {
  return envelope.content.type === "tool_use" && isPlanningToolName(envelope.content.toolName);
}

function isFileWriteEnvelope(envelope: AgentEventEnvelope): boolean {
  return envelope.content.type === "file_write";
}

function readingAnchorProps(id: string): Record<typeof CHAT_READING_ANCHOR_DATA_ATTRIBUTE, string> {
  return { [CHAT_READING_ANCHOR_DATA_ATTRIBUTE]: id };
}
