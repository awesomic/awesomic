import { Check, X } from "lucide-react";
import { Cancel01Icon, Tick02Icon } from "@/components/maia/hugeicons";
import type { PromptVoiceStatus } from "@/components/prompt/use-prompt-voice-input";
import { VoiceEqualizer } from "@/components/prompt/VoiceEqualizer";
import { Button } from "@/components/ui";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import { ROUND_COMPOSER_ACTION_CLASS } from "./round-composer-action";

interface VoiceRecordingBarProps {
  /** A busy take: `requesting_permission`, `recording` or `transcribing`. */
  status: PromptVoiceStatus;
  /** The take's length, already formatted as `m:ss`. */
  elapsed: string;
  /** In the last stretch before the auto-stop: the timer turns to the warning color. */
  nearLimit?: boolean;
  /** Seconds before the auto-stop; read out by the timer while `nearLimit`. */
  secondsLeft?: number;
  analyser: AnalyserNode | null;
  onCancel: () => void;
  onStop: () => void;
}

/**
 * The phone new-chat composer's dictation, filling its whole action row: cancel, the
 * live dot, timer and waveform, then a round confirm where Send was. Presentation only;
 * `VoicePromptControl` owns the take and renders this while it is busy.
 */
export function VoiceRecordingBar({
  status,
  elapsed,
  nearLimit = false,
  secondsLeft = 0,
  analyser,
  onCancel,
  onStop,
}: VoiceRecordingBarProps) {
  const transcribing = status === "transcribing";
  const cancelLabel = transcribing
    ? "Cancel transcription"
    : status === "requesting_permission"
      ? "Cancel microphone request"
      : "Cancel recording";
  return (
    <div
      className="flex h-11 w-full min-w-0 items-center gap-2.5 animate-in fade-in-0 duration-[var(--dur-composer-grow)] ease-[var(--ease-composer-grow)] motion-reduce:animate-none"
      data-voice-status={status}
      data-voice-recording-bar
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="h-9 min-h-9 w-9 min-w-9 shrink-0 rounded-md"
        data-composer-icon-action
        onClick={onCancel}
        aria-label={cancelLabel}
      >
        <ScopedIcon lucide={X} hugeicons={Cancel01Icon} className="size-4" />
      </Button>
      {transcribing ? (
        <div className="flex min-w-0 flex-1 items-center gap-2.5" role="status">
          <span className="flex h-4 shrink-0 items-center gap-0.5" aria-hidden="true">
            {[0, 1, 2, 3].map((dot) => (
              <span key={dot} className="voice-transcribing-dot h-1 w-1 rounded-full bg-primary" />
            ))}
          </span>
          <span className="min-w-0 truncate text-sm text-muted-foreground">Transcribing…</span>
        </div>
      ) : (
        <>
          <span className="size-1.5 shrink-0 rounded-full bg-destructive" aria-hidden="true" />
          <span
            className="shrink-0 text-sm tabular-nums text-muted-foreground data-near-limit:font-medium data-near-limit:text-warning"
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
          <VoiceEqualizer analyser={analyser} className="h-full min-w-0 flex-1 text-muted-foreground" />
        </>
      )}
      {/* Where Send was. Greyed with a spinner while transcribing, as Send is while it sends. */}
      <Button
        type="button"
        size="composer"
        className={`shrink-0 ${ROUND_COMPOSER_ACTION_CLASS}`}
        onClick={onStop}
        disabled={status !== "recording"}
        aria-label={transcribing ? "Transcribing" : "Stop and transcribe"}
      >
        {transcribing ? (
          <span className="size-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
        ) : (
          <ScopedIcon lucide={Check} hugeicons={Tick02Icon} className="size-4" />
        )}
      </Button>
    </div>
  );
}
