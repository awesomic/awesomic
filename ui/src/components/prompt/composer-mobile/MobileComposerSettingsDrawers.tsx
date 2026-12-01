import { Check } from "lucide-react";
import { type Dispatch, memo, type RefObject, type SetStateAction } from "react";
import type { AgentReasoningEffort, SessionSkill } from "@/api/agent-session";
import { ContextWindowStatsCard } from "@/components/prompt/ContextWindowStatsCard";
import type { PromptComposerEditorHandle } from "@/components/prompt/PromptComposerEditor";
import { TRIAL_LOCKED_TAG } from "@/components/task-settings/trial-locked-model";
import { Button, Drawer, DrawerContent, DrawerHeader, DrawerTitle, DrawerTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { type AgentModelId, getReasoningLevel, reasoningControlFor, reasoningLevelsFor } from "@/lib/agent-models";
import { type buildContextWindowStats, shouldShowContextWindowStats } from "@/lib/context-window-stats";
import { isTrialLockedEffort, trialAgentReasoningEffort, useTrialModelPolicy } from "@/lib/trial-model-policy";
import {
  contextRingToneClass,
  MobileContextRing,
  MobileReasoningBars,
  WidePhoneSettingLabel,
} from "./mobile-composer-parts";
import { WIDE_PHONE_LABELLED_SETTING_CLASS } from "./mobile-composer-surface";

export interface MobileComposerSettingsDrawersProps {
  effortSheetOpen: boolean;
  contextSheetOpen: boolean;
  submitting: boolean;
  creatingBusy: boolean;
  reasoningEffort: AgentReasoningEffort;
  fixedReasoningEffort: AgentReasoningEffort | undefined;
  /**
   * The selected model, so this drawer can ask `reasoningControlFor` the same
   * question the desktop selector and the send path ask. Branching on
   * `fixedReasoningEffort` alone offered every tier for a model that accepts
   * none, and the worker rejects each of them.
   */
  model: AgentModelId;
  contextStats: ReturnType<typeof buildContextWindowStats>;
  /** The same detail the desktop stats popover carries, including Compact. */
  loadedSkills?: readonly SessionSkill[];
  sessionSpendUsd?: number | null;
  onCompact?: () => void;
  compacting?: boolean;
  editorRef: RefObject<PromptComposerEditorHandle | null>;
  setEffortSheetOpen: Dispatch<SetStateAction<boolean>>;
  setContextSheetOpen: Dispatch<SetStateAction<boolean>>;
  persistReasoningEffort: (effort: AgentReasoningEffort) => void;
}

export const MobileComposerSettingsDrawers = memo(function MobileComposerSettingsDrawers({
  effortSheetOpen,
  contextSheetOpen,
  submitting,
  creatingBusy,
  reasoningEffort: savedReasoningEffort,
  fixedReasoningEffort,
  model,
  contextStats,
  loadedSkills,
  sessionSpendUsd,
  onCompact,
  compacting,
  editorRef,
  setEffortSheetOpen,
  setContextSheetOpen,
  persistReasoningEffort,
}: MobileComposerSettingsDrawersProps) {
  // A free trial runs up to Medium: a saved High reads as Medium, and the
  // higher tiers are listed locked (`trial-model-policy.ts`).
  const trialPolicy = useTrialModelPolicy();
  // A model with no Studio reasoning axis gets no effort affordance at all —
  // not a locked pill, which would imply a tier it will run at. `none` means
  // the request carries no effort and the provider picks its own.
  const reasoningControl = reasoningControlFor(model);
  // Callers pass the saved preference, which can name a tier this model lacks
  // (Medium on GLM 5.3, which on a trial runs Low). Show and check the tier
  // the send path will run.
  const shownEffort = trialAgentReasoningEffort(trialPolicy, model, savedReasoningEffort);

  return (
    <>
      {reasoningControl === "none" ? null : fixedReasoningEffort ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled
          aria-label={`Effort: ${getReasoningLevel(fixedReasoningEffort).label}`}
          data-composer-setting
          className={cn("size-9 min-h-9 shrink-0 px-0 font-normal", WIDE_PHONE_LABELLED_SETTING_CLASS)}
        >
          <MobileReasoningBars activeBars={getReasoningLevel(fixedReasoningEffort).bars} />
          <WidePhoneSettingLabel>{getReasoningLevel(fixedReasoningEffort).label}</WidePhoneSettingLabel>
        </Button>
      ) : (
        <Drawer open={effortSheetOpen} onOpenChange={setEffortSheetOpen}>
          <DrawerTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={submitting || creatingBusy}
              aria-label={`Effort: ${getReasoningLevel(shownEffort).label}`}
              data-composer-setting
              className={cn("size-9 min-h-9 shrink-0 px-0 font-normal", WIDE_PHONE_LABELLED_SETTING_CLASS)}
            >
              <MobileReasoningBars activeBars={getReasoningLevel(shownEffort).bars} />
              <WidePhoneSettingLabel>{getReasoningLevel(shownEffort).label}</WidePhoneSettingLabel>
            </Button>
          </DrawerTrigger>
          <DrawerContent
            className="max-h-[70dvh] pb-[calc(var(--app-inset-bottom)+0.5rem)]"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              editorRef.current?.focus();
            }}
          >
            <DrawerHeader>
              <DrawerTitle>Effort</DrawerTitle>
            </DrawerHeader>
            {/* pb-6 doubles the room under the last option (Extra High) so it does not read as cut off. */}
            <div className="flex flex-col gap-0.5 overflow-y-auto px-2 pb-6">
              <MobileEffortList
                model={model}
                selectedEffort={shownEffort}
                onPick={(effort) => {
                  setEffortSheetOpen(false);
                  persistReasoningEffort(effort);
                }}
              />
            </div>
          </DrawerContent>
        </Drawer>
      )}
      {shouldShowContextWindowStats(contextStats) ? (
        <Drawer open={contextSheetOpen} onOpenChange={setContextSheetOpen}>
          <DrawerTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`Context: ${contextStats.percentLabel}`}
              data-composer-setting
              className={cn("size-9 min-h-9 shrink-0 px-0 font-normal", contextRingToneClass(contextStats.tone))}
            >
              <MobileContextRing percent={contextStats.usedPercent} />
            </Button>
          </DrawerTrigger>
          <DrawerContent
            className="max-h-[70dvh] pb-[calc(var(--app-inset-bottom)+0.5rem)]"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              editorRef.current?.focus();
            }}
          >
            <DrawerHeader>
              <DrawerTitle>Context</DrawerTitle>
            </DrawerHeader>
            <div className="flex flex-col gap-3 overflow-y-auto px-4 pb-2">
              <ContextWindowStatsCard
                stats={contextStats}
                {...(loadedSkills ? { loadedSkills } : {})}
                {...(sessionSpendUsd !== undefined ? { sessionSpendUsd } : {})}
                {...(onCompact ? { onCompact } : {})}
                {...(compacting ? { compacting } : {})}
              />
            </div>
          </DrawerContent>
        </Drawer>
      ) : null}
    </>
  );
});

/**
 * The reasoning levels of `model`, the free trial's higher tiers listed locked. Shared by the effort
 * sheet and the new-chat settings card.
 */
const EFFORT_ROW_CLASS = "flex min-h-11 w-full items-center gap-2 rounded-md px-3 text-left text-sm text-foreground";
/** A tiled row is taller, its tile flush with the card's left edge and spaced from the label like the card's other rows. */
const EFFORT_ROW_TILED_CLASS = "min-h-15 gap-3 pl-0";

export function MobileEffortList({
  model,
  selectedEffort,
  onPick,
  showBars = false,
}: {
  model: AgentModelId;
  /** The tier the send path will run, checked in the list. */
  selectedEffort: AgentReasoningEffort;
  onPick: (effort: AgentReasoningEffort) => void;
  /** Leads each level with its bars on a soft tile, as the settings card's tab and capsule draw it. */
  showBars?: boolean;
}) {
  const trialPolicy = useTrialModelPolicy();
  return (
    <>
      {reasoningLevelsFor(model).map((level) =>
        isTrialLockedEffort(trialPolicy, level.effort) ? (
          <div
            key={level.id}
            aria-disabled
            className={cn(EFFORT_ROW_CLASS, "opacity-60", showBars && EFFORT_ROW_TILED_CLASS)}
          >
            {showBars ? (
              <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted">
                <MobileReasoningBars activeBars={level.bars} />
              </span>
            ) : null}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{level.label}</span>
              <span className="truncate text-xs text-muted-foreground">{level.description}</span>
            </span>
            <span className="shrink-0 text-xs text-muted-foreground">{TRIAL_LOCKED_TAG}</span>
          </div>
        ) : (
          <button
            key={level.id}
            type="button"
            onClick={() => onPick(level.effort)}
            className={cn(EFFORT_ROW_CLASS, "hover:bg-accent", showBars && EFFORT_ROW_TILED_CLASS)}
          >
            {showBars ? (
              <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted">
                <MobileReasoningBars activeBars={level.bars} />
              </span>
            ) : null}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{level.label}</span>
              <span className="truncate text-xs text-muted-foreground">{level.description}</span>
            </span>
            {level.effort === selectedEffort ? <Check className="size-4 shrink-0 text-foreground" /> : null}
          </button>
        ),
      )}
    </>
  );
}
