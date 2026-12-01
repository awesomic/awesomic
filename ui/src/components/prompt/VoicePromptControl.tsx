import { cva } from "class-variance-authority";
import { Check, ChevronDown, Mic, X } from "lucide-react";
import { memo, type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { ArrowDown01Icon, Cancel01Icon, Mic01Icon, Tick02Icon } from "@/components/maia/hugeicons";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useIsMobile,
} from "@/components/ui";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import { VoiceRecordingBar } from "./composer-mobile/voice-recording-bar";
import type { PromptComposerEditorHandle } from "./PromptComposerEditor";
import type { PromptDocumentSelection } from "./prompt-document";
import { usePromptVoiceInput } from "./use-prompt-voice-input";
import { resolveAutoStart } from "./voice-autostart";
import { formatRecordingElapsed, isRecordingNearLimit, recordingSecondsLeft } from "./voice-recording-limits";

interface VoicePromptControlProps {
  composerRef: RefObject<PromptComposerEditorHandle | null>;
  /** Project the transcript lands in; its team is billed for the transcription. */
  projectId?: string | null;
  onTranscriptAtSelection: (transcript: string, selection: PromptDocumentSelection) => void;
  onBusyChange?: (busy: boolean) => void;
  /** Fires with the live analyser while recording (null otherwise) so the
   *  composer can paint the full-width in-field equalizer. */
  onRecordingChange?: (analyser: AnalyserNode | null) => void;
  onError?: (message: string) => void;
  disabled?: boolean;
  /** When flipped true, start recording immediately (used when the collapsed
   *  mobile composer expands on a mic tap so the single instance owns the take). */
  autoStart?: boolean;
  onAutoStartConsumed?: () => void;
  /** Mobile only: drop the microphone-selector dropdown for a single-mic
   *  layout. Scoped to the new-chat composer; shared callers (AgentPromptBar)
   *  keep the selector. */
  hideDeviceSelector?: boolean;
  /** `lg`: the in-chat phone composer's larger microphone menu. The menu is
   *  portalled out of the composer, so its size travels as a prop. */
  menuSize?: "default" | "lg";
  /** The phone new-chat composer's dictation takes its whole action row:
   *  cancel, the live waveform after a timer, and a round confirm sized like
   *  Send. It draws its own waveform, so `onRecordingChange` is not needed. */
  recordingBar?: boolean;
}

// The microphone menu at its two sizes; `lg` is a quarter larger for a phone thumb.
const voiceDeviceMenuVariants = cva("", {
  variants: { size: { default: "w-52", lg: "w-65" } },
  defaultVariants: { size: "default" },
});
const voiceDeviceMenuTextVariants = cva("", {
  variants: { size: { default: "text-xs", lg: "text-sm" } },
  defaultVariants: { size: "default" },
});
const voiceDeviceMenuItemVariants = cva("", {
  variants: { size: { default: "", lg: "min-h-9 py-2 text-sm [&_svg:not([class*='size-'])]:size-4.5" } },
  defaultVariants: { size: "default" },
});
const voiceDeviceMeterVariants = cva("flex flex-1 items-center justify-end gap-px", {
  variants: { size: { default: "h-6", lg: "h-7.5" } },
  defaultVariants: { size: "default" },
});
const voiceDeviceMeterBarVariants = cva(
  "origin-center rounded-full bg-primary transition-transform duration-75 motion-reduce:transition-none",
  {
    variants: { size: { default: "h-6 w-1", lg: "h-7.5 w-1.25" } },
    defaultVariants: { size: "default" },
  },
);

// The recording timer: centered in the inline row, left-aligned in the single-mic bar.
// `data-near-limit` (the last stretch before the auto-stop) turns it to the warning color.
const voiceTimerVariants = cva(
  "text-xs tabular-nums text-muted-foreground data-near-limit:font-medium data-near-limit:text-warning",
  {
    variants: { single: { true: "pl-1.5 text-left", false: "min-w-8 text-center" } },
    defaultVariants: { single: false },
  },
);

// The "Recording kept" strip after a failed transcription, at the row's two heights:
// `single` is the phone single-mic composer, which uses the larger touch target.
const voiceKeptBarVariants = cva(
  "flex shrink-0 items-center gap-1 rounded-md border border-warning/30 bg-warning/10 pl-2 text-xs text-foreground",
  {
    variants: { single: { true: "h-9 min-h-9", false: "h-7 min-h-7" } },
    defaultVariants: { single: false },
  },
);
// min-w-max!: the phone composer forces every button in its slot to an icon square.
const voiceKeptRetryVariants = cva("shrink-0 px-2 font-medium min-w-max!", {
  variants: { single: { true: "h-9 min-h-9", false: "h-7 min-h-7" } },
  defaultVariants: { single: false },
});
const voiceKeptDiscardVariants = cva("", {
  variants: { single: { true: "h-9 min-h-9 w-9 min-w-9", false: "h-7 min-h-7 w-7 min-w-7" } },
  defaultVariants: { single: false },
});

const DEFAULT_AUDIO_INPUT_VALUE = "default-audio-input";
const AUDIO_INPUT_LEVEL_BAR_WEIGHTS = [0.24, 0.42, 0.68, 0.9, 0.56, 1, 0.74, 0.46, 0.82, 0.62, 0.34] as const;

interface AudioInputLevelMeterProps {
  level: number;
  className: string;
  barClassName: string;
}

function AudioInputLevelMeter({ level, className, barClassName }: AudioInputLevelMeterProps) {
  return (
    <span className={className} data-audio-input-level-meter aria-hidden="true">
      {AUDIO_INPUT_LEVEL_BAR_WEIGHTS.map((weight) => (
        <span
          key={weight}
          className={barClassName}
          style={{ transform: `scaleY(${Math.max(0.22, level * weight)})` }}
        />
      ))}
    </span>
  );
}

export const VoicePromptControl = memo(function VoicePromptControl({
  composerRef,
  projectId = null,
  onTranscriptAtSelection,
  onBusyChange,
  onRecordingChange,
  onError,
  disabled = false,
  autoStart = false,
  onAutoStartConsumed,
  hideDeviceSelector = false,
  menuSize = "default",
  recordingBar = false,
}: VoicePromptControlProps) {
  const isMobile = useIsMobile();
  // The compact single-mic + full-width recording layout is specific to the new
  // mobile chat composer. Shared callers (AgentPromptBar) opt out so their
  // toolbar keeps the desktop-sized controls and the microphone selector.
  const singleMicComposer = isMobile && hideDeviceSelector;
  const selectionRef = useRef<PromptDocumentSelection>({ start: 0, end: 0 });
  const autoStartConsumedRef = useRef(false);

  const handleTranscript = useCallback(
    (transcript: string) => {
      onTranscriptAtSelection(transcript, selectionRef.current);
    },
    [onTranscriptAtSelection],
  );
  const voice = usePromptVoiceInput({ projectId, onTranscript: handleTranscript, ...(onError ? { onError } : {}) });
  const busy =
    voice.status === "requesting_permission" || voice.status === "recording" || voice.status === "transcribing";
  const recording = voice.status === "recording";

  // Before paint: a host that lays its row out around dictation (`recordingBar`)
  // must not show one frame of the bar beside the controls it replaces.
  useLayoutEffect(() => onBusyChange?.(busy), [busy, onBusyChange]);
  useEffect(() => {
    onRecordingChange?.(recording ? voice.analyser : null);
  }, [recording, voice.analyser, onRecordingChange]);
  useEffect(() => () => onRecordingChange?.(null), [onRecordingChange]);

  // Auto-start once when the parent requests it (collapsed composer expanding
  // into a recording take). Guarded so it fires a single time per flag rising edge.
  // biome-ignore lint/correctness/useExhaustiveDependencies: fires once on the autoStart rising edge; voice/composer are stable refs.
  useEffect(() => {
    const { start, consumed } = resolveAutoStart(autoStart, autoStartConsumedRef.current);
    autoStartConsumedRef.current = consumed;
    if (!start) return;
    selectionRef.current = composerRef.current?.getSelection() ?? { start: 0, end: 0 };
    void voice.start();
    onAutoStartConsumed?.();
  }, [autoStart]);

  // "Try again" lands the transcript where the caret is now: the text may have been edited
  // since the take, so the selection from before it could point at the wrong words.
  const handleRetry = () => {
    selectionRef.current = composerRef.current?.getSelection() ?? { start: 0, end: 0 };
    voice.retry();
  };

  const handleClick = () => {
    if (voice.status === "requesting_permission" || voice.status === "transcribing") {
      voice.cancel();
      return;
    }
    selectionRef.current = composerRef.current?.getSelection() ?? { start: 0, end: 0 };
    void voice.start();
  };

  const idleLabel =
    voice.status === "requesting_permission"
      ? "Cancel microphone request"
      : voice.status === "error"
        ? "Try voice input again"
        : "Use voice input";

  const elapsed = formatRecordingElapsed(voice.elapsedSeconds);
  const nearLimit = isRecordingNearLimit(voice.elapsedSeconds);
  const secondsLeft = recordingSecondsLeft(voice.elapsedSeconds);
  const selectedAudioInputValue = voice.selectedAudioInputDeviceId ?? DEFAULT_AUDIO_INPUT_VALUE;

  // The row-wide take, from the microphone request to the transcript: the same
  // bar throughout, so moving between its states never re-runs its fade-in.
  if (recordingBar && busy) {
    return (
      <VoiceRecordingBar
        status={voice.status}
        elapsed={elapsed}
        nearLimit={nearLimit}
        secondsLeft={secondsLeft}
        analyser={voice.analyser}
        onCancel={voice.cancel}
        onStop={voice.stop}
      />
    );
  }

  // Recording — our composition: elapsed + cancel (✗) + a black confirm (✓)
  // that stops and transcribes. The waveform itself is the full-width
  // equalizer the composer overlays on the input field.
  if (recording) {
    return (
      <div
        className={`flex items-center gap-2 ${singleMicComposer ? "h-9 w-full justify-between" : "h-7"}`}
        data-voice-status="recording"
      >
        <span
          className={voiceTimerVariants({ single: singleMicComposer })}
          role="timer"
          aria-label={
            nearLimit
              ? `Recording, ${elapsed} elapsed, stops in ${secondsLeft} ${secondsLeft === 1 ? "second" : "seconds"}`
              : `Recording, ${elapsed} elapsed`
          }
          data-near-limit={nearLimit || undefined}
        >
          {elapsed}
        </span>
        <div className="flex items-center gap-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className={singleMicComposer ? "h-9 min-h-9 w-9 min-w-9" : "h-7 min-h-7 w-7 min-w-7"}
                onClick={voice.cancel}
                aria-label="Cancel recording"
              >
                <ScopedIcon
                  lucide={X}
                  hugeicons={Cancel01Icon}
                  className={singleMicComposer ? "size-4" : "size-3.5 translate-x-[2px]"}
                />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Cancel recording</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                size="icon-sm"
                className={singleMicComposer ? "h-9 min-h-9 w-9 min-w-9" : "h-7 min-h-7 w-7 min-w-7"}
                onClick={voice.stop}
                aria-label="Stop and transcribe"
              >
                <ScopedIcon
                  lucide={Check}
                  hugeicons={Tick02Icon}
                  className={singleMicComposer ? "size-4" : "size-3.5"}
                />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Stop and transcribe</TooltipContent>
          </Tooltip>
        </div>
      </div>
    );
  }

  if (voice.status === "transcribing") {
    return (
      <div
        className="voice-transcribing-sheen relative flex h-7 min-w-0 items-center gap-2 overflow-hidden rounded-md border border-primary/20 bg-primary/10 px-2 text-xs text-foreground shadow-sm"
        role="status"
        data-voice-status="transcribing"
      >
        <span className="relative z-10 flex h-4 items-center gap-0.5" aria-hidden="true">
          {[0, 1, 2, 3].map((dot) => (
            <span key={dot} className="voice-transcribing-dot h-1 w-1 rounded-full bg-primary" />
          ))}
        </span>
        <span className="relative z-10 hidden whitespace-nowrap font-medium sm:inline">Transcribing</span>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="relative z-10 h-6 min-h-6 w-6 min-w-6"
          onClick={voice.cancel}
          aria-label="Cancel transcription"
        >
          <ScopedIcon lucide={X} hugeicons={Cancel01Icon} className="size-3.5" />
        </Button>
      </div>
    );
  }

  // A finished take whose transcription failed is kept: offer to send it again or drop it.
  if (voice.status === "error" && voice.hasRetainedRecording) {
    return (
      <div
        className={voiceKeptBarVariants({ single: singleMicComposer })}
        role="status"
        aria-label="Recording kept after a failed transcription"
        data-voice-status="kept"
      >
        <ScopedIcon lucide={Mic} hugeicons={Mic01Icon} className="size-3.5 shrink-0 text-warning" />
        <span className="hidden whitespace-nowrap font-medium sm:inline">Recording kept</span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className={voiceKeptRetryVariants({ single: singleMicComposer })}
          disabled={disabled}
          onClick={handleRetry}
        >
          Try again
        </Button>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className={voiceKeptDiscardVariants({ single: singleMicComposer })}
              onClick={voice.discard}
              aria-label="Discard recording"
            >
              <ScopedIcon lucide={X} hugeicons={Cancel01Icon} className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Discard recording</TooltipContent>
        </Tooltip>
      </div>
    );
  }

  if (singleMicComposer) {
    return (
      <div className="flex min-w-0 items-center">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="h-9 min-h-9 w-9 min-w-9 shrink-0 overflow-hidden rounded-md"
              aria-label={idleLabel}
              data-composer-icon-action
              data-composer-mic
              disabled={disabled}
              onClick={handleClick}
              data-voice-status={voice.status}
            >
              {voice.status === "requesting_permission" ? (
                <span className="voice-transcribing-dot size-1.5 rounded-full bg-primary" />
              ) : (
                <ScopedIcon lucide={Mic} hugeicons={Mic01Icon} className="size-5.25 -translate-x-1" />
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{idleLabel}</TooltipContent>
        </Tooltip>
      </div>
    );
  }

  // Idle — our mic button, with the team's microphone-selector dropdown added
  // beside it so the picker functionality is preserved in our layout.
  return (
    <div className="flex min-w-0 items-center">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="h-7 min-h-7 w-7 min-w-7 overflow-hidden rounded-r-none"
            aria-label={idleLabel}
            data-composer-icon-action
            data-composer-mic
            disabled={disabled}
            onClick={handleClick}
            data-voice-status={voice.status}
          >
            {voice.status === "requesting_permission" ? (
              <span className="voice-transcribing-dot size-1.5 rounded-full bg-primary" />
            ) : (
              <ScopedIcon lucide={Mic} hugeicons={Mic01Icon} className="size-4.5" />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{idleLabel}</TooltipContent>
      </Tooltip>
      <DropdownMenu
        onOpenChange={(open) => {
          if (open) {
            void voice.startAudioInputPreview();
          } else {
            voice.stopAudioInputPreview();
          }
        }}
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="-ml-1 h-7 min-h-7 w-4 min-w-4 rounded-l-none border-l border-border/70"
                aria-label="Choose microphone"
                disabled={disabled || busy}
                data-voice-input-selector
              >
                <ScopedIcon lucide={ChevronDown} hugeicons={ArrowDown01Icon} className="size-3" />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent>Choose microphone</TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="end" className={voiceDeviceMenuVariants({ size: menuSize })}>
          {voice.audioInputPreviewError ? (
            <p
              className={voiceDeviceMenuTextVariants({ size: menuSize, className: "px-2 py-1.5 text-destructive" })}
              role="status"
            >
              {voice.audioInputPreviewError}
            </p>
          ) : (
            <div className="flex items-center gap-2 px-2 py-2" role="status" aria-label="Live microphone input level">
              <span
                className={voiceDeviceMenuTextVariants({ size: menuSize, className: "shrink-0 text-muted-foreground" })}
              >
                Listening
              </span>
              <AudioInputLevelMeter
                level={voice.audioInputLevel}
                className={voiceDeviceMeterVariants({ size: menuSize })}
                barClassName={voiceDeviceMeterBarVariants({ size: menuSize })}
              />
            </div>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuRadioGroup
            value={selectedAudioInputValue}
            onValueChange={(value) => {
              const deviceId = value === DEFAULT_AUDIO_INPUT_VALUE ? null : value;
              voice.selectAudioInputDevice(deviceId);
              void voice.startAudioInputPreview(deviceId);
            }}
          >
            <DropdownMenuRadioItem
              value={DEFAULT_AUDIO_INPUT_VALUE}
              className={voiceDeviceMenuItemVariants({ size: menuSize })}
              onSelect={(event) => event.preventDefault()}
            >
              Default microphone
            </DropdownMenuRadioItem>
            {voice.audioInputDevices.map((device) => (
              <DropdownMenuRadioItem
                key={device.deviceId}
                value={device.deviceId}
                className={voiceDeviceMenuItemVariants({ size: menuSize })}
                onSelect={(event) => event.preventDefault()}
              >
                {device.label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
});
