import { ArrowRight, ArrowUp, Mic } from "lucide-react";
import { memo, type ReactElement, type ReactNode, type RefObject, useRef } from "react";
import type { PromptComposerEditorHandle } from "@/components/prompt/PromptComposerEditor";
import type { PromptDocumentSelection } from "@/components/prompt/prompt-document";
import { VoicePromptControl } from "@/components/prompt/VoicePromptControl";
import { Button } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { ROUND_COMPOSER_ACTION_CLASS } from "./round-composer-action";
import { useFitRowScale } from "./use-fit-row-scale";

/** On a wide phone the chat's round Send arrow is a labelled pill again, as on desktop. */
const WIDE_PHONE_SEND_PILL_CLASS =
  "phone-wide:w-auto! phone-wide:px-4! phone-landscape-wide:w-auto! phone-landscape-wide:px-4!";
const WIDE_PHONE_SEND_LABEL_CLASS = "phone-wide:not-sr-only phone-landscape-wide:not-sr-only";

/** A chat sends forward (→); the new-chat composer sends up (↑), as Explore's inline composer does. */
const SEND_ICON = { right: ArrowRight, up: ArrowUp } as const;

export interface MobileComposerLayoutProps {
  collapsed: boolean;
  voiceBusy: boolean;
  submitting: boolean;
  disabled: boolean;
  canSubmit: boolean;
  pendingVoiceStart: boolean;
  /** Project the composer writes into, forwarded to voice transcription. */
  projectId: string | null;
  editorRef: RefObject<PromptComposerEditorHandle | null>;
  editorNode: ReactNode;
  editorAuxNode?: ReactNode;
  /** Attachment / import trigger, rendered in the pill and in the expanded row. */
  addButton: ReactNode;
  addDrawer?: ReactNode;
  /** Pickers that belong to this composer's context (model, effort, project…). */
  settingsRow?: ReactNode;
  /**
   * Sits before Send rather than replacing it — a chat shows Pause while the
   * agent runs. On a phone Return writes a new line, so Send is the only way to
   * queue a follow-up and has to stay on screen next to Pause.
   */
  stopAction?: ReactNode;
  /** The outer new-chat host hides device selection; chat keeps it available. */
  hideVoiceDeviceSelector?: boolean;
  /** A chat enlarges its microphone menu; the new-chat host keeps the default. */
  voiceMenuSize?: "default" | "lg";
  /** A host may supply contextual copy; task and chat composers both use Send. */
  submitLabel?: string;
  submitAriaLabel?: string;
  /**
   * Folds the actions into the pickers' row. A chat has no project to pick, so
   * everything fits on one line and the composer stays a line shorter.
   */
  singleActionRow?: boolean;
  /**
   * In the single row, Add leads the row instead of sitting before the mic. The
   * new-chat composer opens its row with Add, so its pickers read left to right
   * after it.
   */
  addButtonFirst?: boolean;
  /** How far the single row may shrink to stay on one line (see `useFitRowScale`). */
  minRowScale?: number;
  /**
   * In the single row, dictation takes the row in place: Add, the pickers, the mic and Send step aside
   * for cancel, the live waveform with its timer, and a round confirm, at the row's fitted scale, so the
   * composer keeps its height and the prompt stays readable above. The new-chat composer opts in; a
   * chat keeps its pickers and Pause on screen while dictating.
   */
  dictationTakesRow?: boolean;
  /** Arrow drawn in the round Send of the single row. */
  sendIcon?: keyof typeof SEND_ICON;
  onExpandForVoice: () => void;
  onSubmit: () => void;
  onVoiceTranscript: (transcript: string, selection: PromptDocumentSelection) => void;
  onVoiceBusyChange: (busy: boolean) => void;
  /** Live analyser while recording, for a host that paints the equalizer over its editor. */
  onVoiceAnalyserChange?: (analyser: AnalyserNode | null) => void;
  onVoiceAutoStartConsumed: () => void;
  onVoiceError: (message: string) => void;
}

/**
 * Row layout of the mobile composer, shared by the new-chat composer and the one
 * inside a chat: collapsed it is a pill of add + one line + mic, expanded it is
 * the writing surface with its actions under it and the pickers below those. The
 * two hosts differ only in what they feed in, so they can't feel different.
 */
export const MobileComposerLayout = memo(function MobileComposerLayout({
  collapsed,
  voiceBusy,
  submitting,
  disabled,
  canSubmit,
  pendingVoiceStart,
  projectId,
  editorRef,
  editorNode,
  editorAuxNode,
  addButton,
  addDrawer,
  settingsRow,
  stopAction,
  hideVoiceDeviceSelector = false,
  voiceMenuSize = "default",
  submitLabel = "Send",
  submitAriaLabel = "Send prompt",
  singleActionRow = false,
  addButtonFirst = false,
  minRowScale,
  dictationTakesRow = false,
  sendIcon = "right",
  onExpandForVoice,
  onSubmit,
  onVoiceTranscript,
  onVoiceBusyChange,
  onVoiceAnalyserChange,
  onVoiceAutoStartConsumed,
  onVoiceError,
}: MobileComposerLayoutProps): ReactElement {
  const SendIcon = SEND_ICON[sendIcon];
  const pickerFrameRef = useRef<HTMLDivElement>(null);
  const pickerRowRef = useRef<HTMLDivElement>(null);
  // The chat's single row holds every picker and action; on the narrowest
  // phones it shrinks as a whole instead of wrapping. In a chat, dictation gives
  // the actions a full-width row of their own, so it is left to wrap then. Where
  // dictation takes the row (`dictationTakesRow`), the row holds the scale it had,
  // so the recording bar sits exactly where the controls were. Folding keeps the
  // fit: the fold animates from the row's current height, so releasing it there
  // would flash the wrapped row as the composer closes.
  const recordingRow = singleActionRow && dictationTakesRow;
  const dictatingInRow = recordingRow && voiceBusy;
  useFitRowScale(
    pickerFrameRef,
    pickerRowRef,
    singleActionRow && (!voiceBusy || recordingRow),
    minRowScale,
    dictatingInRow,
  );
  const actions = (
    <>
      <VoicePromptControl
        composerRef={editorRef}
        projectId={projectId}
        onTranscriptAtSelection={onVoiceTranscript}
        onBusyChange={onVoiceBusyChange}
        {...(onVoiceAnalyserChange ? { onRecordingChange: onVoiceAnalyserChange } : {})}
        onError={onVoiceError}
        disabled={submitting || disabled}
        autoStart={pendingVoiceStart}
        onAutoStartConsumed={onVoiceAutoStartConsumed}
        hideDeviceSelector={hideVoiceDeviceSelector}
        menuSize={voiceMenuSize}
        recordingBar={recordingRow}
      />
      {stopAction}
      {/* Mounted while the prompt is empty (greyed), so the first keystroke
          recolours it in place instead of pushing the mic aside. Dictation owns
          the row until it has text to send. */}
      {voiceBusy && (dictatingInRow || !canSubmit) ? null : (
        <Button
          // Explicitly not a submit button: this composer lives inside a form,
          // so the default type would send the prompt twice — once through the
          // form and once through this handler.
          type="button"
          onClick={onSubmit}
          disabled={!canSubmit}
          size="composer"
          className={cn(
            "shrink-0",
            // In a chat the actions share one row with the model, effort and
            // context pickers; the labelled pill made that row wider than a
            // phone, so it wrapped. A round arrow the size of the other icon
            // actions keeps everything on one line, Pause or not. A wide phone
            // has the room for the label again.
            singleActionRow
              ? cn(ROUND_COMPOSER_ACTION_CLASS, WIDE_PHONE_SEND_PILL_CLASS)
              : // Beside Pause, narrow phones keep a round arrow target so the
                // wider labelled pill cannot crowd the other actions.
                stopAction && "max-[413px]:min-w-9! max-[413px]:w-9! max-[413px]:px-0!",
          )}
          aria-label={submitAriaLabel}
        >
          <span
            className={cn(
              singleActionRow ? ["sr-only", WIDE_PHONE_SEND_LABEL_CLASS] : stopAction && "max-[413px]:sr-only",
            )}
          >
            {submitLabel}
          </span>
          {submitting ? (
            <span className="size-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
          ) : (
            <SendIcon className="size-4" />
          )}
        </Button>
      )}
    </>
  );

  return (
    <div
      className={cn(
        "flex w-full min-w-0 flex-col transition-[gap] duration-[var(--dur-composer-grow)] ease-[var(--ease-composer-grow)] motion-reduce:transition-none",
        collapsed ? "h-full justify-center gap-0" : "gap-2",
      )}
    >
      <div className="flex items-center gap-1">
        {collapsed && !voiceBusy ? addButton : null}
        <div className="min-w-0 flex-1">{editorNode}</div>
        {collapsed ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="h-9 min-h-9 w-9 min-w-9 shrink-0 overflow-hidden rounded-md"
            aria-label="Use voice input"
            data-composer-icon-action
            data-composer-mic
            disabled={submitting || disabled}
            onClick={onExpandForVoice}
          >
            <Mic className="size-4 -translate-x-1" />
          </Button>
        ) : null}
      </div>
      {editorAuxNode}
      {addDrawer}
      {/* Grid rows carry the fold: 0fr → 1fr is a real transition, where a
          hidden row would simply appear at full height. */}
      <div
        data-composer-fold={collapsed ? "collapsed" : "expanded"}
        className={cn(
          "grid transition-[grid-template-rows] duration-[var(--dur-composer-grow)] ease-[var(--ease-composer-grow)] motion-reduce:transition-none",
          collapsed ? "grid-rows-[0fr]" : "grid-rows-[1fr]",
        )}
      >
        <div
          // Folded away is not just invisible: `inert` keeps the pickers out of
          // the tab order and the accessibility tree while the pill is closed.
          {...(collapsed ? { inert: true } : {})}
          className={cn(
            "flex min-h-0 flex-col gap-2 overflow-hidden transition-opacity duration-[var(--dur-composer-grow)] ease-[var(--ease-composer-grow)] motion-reduce:transition-none",
            collapsed ? "opacity-0" : "opacity-100",
            // The fold clips, so the fitted row's touch targets get room to reach into (ROW_TOUCH_ROOM_PX,
            // ROW_TOUCH_ROOM_ABOVE_PX): the composer's padding and the gap above, clear of taps of its own.
            singleActionRow &&
              !collapsed &&
              "pointer-events-none -mx-2.5 -mt-2 -mb-2.5 px-2.5 pt-2 pb-2.5 *:pointer-events-auto",
          )}
        >
          {/* One row of actions is mounted, never two: a hidden copy would put a
              second voice control in the tree, and both would answer the same
              auto-start with their own microphone session. */}
          {singleActionRow ? null : (
            <div className="flex items-center justify-between gap-2">
              {!voiceBusy ? <span className="shrink-0">{addButton}</span> : null}
              <div className={cn("flex items-center gap-1", voiceBusy && "w-full")}>{actions}</div>
            </div>
          )}
          {settingsRow || singleActionRow ? (
            <div ref={pickerFrameRef}>
              <div ref={pickerRowRef} className="flex flex-wrap items-center gap-1.5">
                {singleActionRow && addButtonFirst && !voiceBusy ? addButton : null}
                {/* Hidden, not unmounted, while dictation holds the row: the pickers keep their state. */}
                {recordingRow ? (
                  <div className={dictatingInRow ? "hidden" : "contents"}>{settingsRow}</div>
                ) : (
                  settingsRow
                )}
                {singleActionRow ? (
                  <div className={cn("ml-auto flex items-center gap-1", voiceBusy && "w-full")}>
                    {!voiceBusy && !addButtonFirst ? addButton : null}
                    {actions}
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
});
