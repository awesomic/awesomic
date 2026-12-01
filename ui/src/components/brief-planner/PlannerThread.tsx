import type { ReactElement } from "react";
import type { BriefPlan } from "@/api/brief-planner";
import { AssistantMessageIdentity, type ChatMessageUser, MessageAvatar } from "@/components/chat/chat-message-avatar";
import { ChatMessageBubble, ChatMessageIdentity, ChatMessageRow } from "@/components/chat/chat-message-parts";
import { Button } from "@/components/ui";
import type { BriefPlannerController } from "@/hooks/use-brief-planner";
import { brandCardState } from "@/lib/brief-planner/brand";
import {
  briefLines,
  ownSiteBehindSavedBrand,
  plannerFailed,
  remixOpeningLine,
  siteLabel,
  unresolvedSites,
} from "@/lib/brief-planner/plan";
import { usePlannerViewStore } from "@/stores/planner-view-store";
import { BrandFoundCard } from "./BrandFoundCard";
import { BRIEF_COPY } from "./copy";
import { PlannerBriefCard } from "./PlannerBriefCard";
import { PlannerFailureCard } from "./PlannerFailureCard";
import { PlannerSwitchedOffCard } from "./PlannerSwitchedOffCard";
import { PlanningLine } from "./PlanningLine";
import { SiteIntentChoice } from "./SiteIntentChoice";

/**
 * The planning step as the chat's own conversation (#4468, #4710): the
 * person's request, then the planner's message — the planning line, the line
 * that opens the questions, and once it has decided, Your brief or the failure
 * with its two choices. The questions themselves are asked in the card that
 * stands in for the composer (`PlannerComposerSlot`). Derived from the stored
 * plan alone, so a reload or a second tab draws the same thing.
 */
export function PlannerThread({
  controller,
  model,
  currentUser,
}: {
  controller: BriefPlannerController;
  /** The model the build will use: the planner's message carries its name, like the agent's. */
  model: string;
  currentUser?: ChatMessageUser | null;
}): ReactElement | null {
  const { plan, progress, busy } = controller;
  const { skippedTaskId, adjustingTaskId, unskip, startAdjusting } = usePlannerViewStore();
  if (!plan || (plan.status !== "planning" && plan.status !== "ready" && plan.status !== "building")) return null;
  const skipped = plan.status === "planning" && skippedTaskId === plan.taskId;
  const adjusting = plan.status === "ready" && adjustingTaskId === plan.taskId;
  const failed = plannerFailed(plan);
  const answered = plan.status === "planning" ? briefLines(plan.rounds.slice(0, -1)) : [];
  const asked = plan.status === "planning" ? (plan.rounds[plan.rounds.length - 1]?.questions.length ?? 0) : 0;
  // The talent's copy (Bring a Talent): the client's words under the client's name, nothing to act on.
  const readOnly = plan.readOnly;
  const clientLabel = readOnly ? (plan.clientName ?? BRIEF_COPY.clientLabel) : undefined;
  const clientUser = readOnly ? null : (currentUser ?? null);

  return (
    <section aria-label={BRIEF_COPY.planning} className="flex flex-col gap-6 px-3 pt-4 pb-6">
      {/* A remix's first message is the clone's "Remixed from …", already in the chat above. */}
      {plan.templateTitle ? null : (
        <ClientMessage
          lines={[{ key: "prompt", text: plan.prompt }]}
          createdAt={plan.createdAt}
          currentUser={clientUser}
          {...(clientLabel ? { label: clientLabel } : {})}
        />
      )}
      {answered.length > 0 ? (
        <ClientMessage
          lines={answered.map((line) => ({ key: line.key, text: `${line.header}: ${line.answer}` }))}
          createdAt={plan.updatedAt}
          currentUser={clientUser}
          {...(clientLabel ? { label: clientLabel } : {})}
        />
      ) : null}
      <ChatMessageRow author="agent">
        <AssistantMessageIdentity model={plan.modelId ?? model} createdAt={plan.updatedAt} />
        <div className="flex w-full min-w-0 max-w-prose flex-col gap-3">
          <OpeningLine plan={plan} />
          {/* A failed plan has no "Planned in…" line: the failure card says what happened. */}
          <PlanningLine running={progress} decision={progress || failed ? null : (plan.planner ?? null)} />
          {!readOnly && (plan.status === "planning" || plan.status === "ready") ? (
            <BrandAndSites controller={controller} plan={plan} />
          ) : null}
          {readOnly ? (
            <p className="text-sm text-muted-foreground">{BRIEF_COPY.readOnlyNote}</p>
          ) : progress ? null : controller.plannerOff ? (
            <PlannerSwitchedOffCard busy={busy} onSend={() => void controller.build("skip")} />
          ) : failed ? (
            <PlannerFailureCard
              message={plan.plannerError ?? ""}
              busy={busy}
              onTryAgain={() => void controller.retryPlanning()}
              onBuildFromRequest={() => void controller.build("skip")}
            />
          ) : plan.status === "planning" && !skipped ? (
            <p className="text-sm text-foreground">
              {asked === 1 ? BRIEF_COPY.oneQuestion : BRIEF_COPY.someQuestions(asked)}
            </p>
          ) : adjusting ? null : (
            <PlannerBriefCard
              plan={plan}
              skipped={skipped}
              busy={busy}
              onBuild={() => void controller.build(skipped ? "skip" : "build")}
              onAdjust={() => (skipped ? unskip() : startAdjusting(plan.taskId))}
            />
          )}
          {!readOnly && controller.error ? (
            <div role="status" className="flex flex-wrap items-center gap-2">
              <p className="text-xs text-destructive">{controller.error}</p>
              {/* A failed build builds again; a failed answer is sent again or the plan is read again. */}
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void controller.retry()}>
                {controller.buildFailed ? BRIEF_COPY.buildAgain : BRIEF_COPY.tryAgain}
              </Button>
            </div>
          ) : null}
        </div>
      </ChatMessageRow>
      {controller.notes.map((note, index) => (
        <ClientMessage
          // biome-ignore lint/suspicious/noArrayIndexKey: notes are only ever appended.
          key={index}
          createdAt={plan.updatedAt}
          currentUser={currentUser ?? null}
          lines={[{ key: "note", text: note }]}
          label={BRIEF_COPY.noteLabel}
        />
      ))}
    </section>
  );
}

function OpeningLine({ plan }: { plan: BriefPlan }): ReactElement | null {
  const opening = remixOpeningLine(plan);
  return opening ? <p className="text-sm font-medium text-foreground">{opening}</p> : null;
}

/** The brand card, the saved brand's note, and the "My brand / Reference" choices. */
function BrandAndSites({ controller, plan }: { controller: BriefPlannerController; plan: BriefPlan }): ReactElement {
  const behindSaved = ownSiteBehindSavedBrand(plan);
  return (
    <>
      <BrandFoundCard
        state={brandCardState(plan.brand)}
        busy={controller.busy}
        onConfirm={() => void controller.confirmBrand()}
      />
      {behindSaved ? (
        <p className="text-sm text-muted-foreground">
          {BRIEF_COPY.savedBrandKept} {siteLabel(behindSaved)}
        </p>
      ) : null}
      {unresolvedSites(plan).map((site) => (
        <SiteIntentChoice
          key={site.url}
          site={site}
          busy={controller.busy}
          onChoose={(intent) => void controller.chooseSite(site.url, intent)}
        />
      ))}
    </>
  );
}

function ClientMessage({
  lines,
  label,
  createdAt,
  currentUser,
}: {
  /** Each line keyed by its owner: a topic asked again in a later round repeats its header and answer. */
  lines: Array<{ key: string; text: string }>;
  label?: string;
  createdAt: string;
  currentUser: ChatMessageUser | null;
}): ReactElement {
  return (
    <ChatMessageRow author="self">
      <ChatMessageIdentity
        side="end"
        avatar={<MessageAvatar kind="user" user={currentUser} currentUser={currentUser} />}
        label={label ?? "You"}
        createdAt={createdAt}
      />
      <ChatMessageBubble>
        {lines.map((line) => (
          <p key={line.key} className="whitespace-pre-wrap break-words">
            {line.text}
          </p>
        ))}
      </ChatMessageBubble>
    </ChatMessageRow>
  );
}
