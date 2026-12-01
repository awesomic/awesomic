/**
 * One voice message may run this long; the recorder stops itself here and sends what it has.
 * At {@link PROMPT_RECORDING_AUDIO_BITS_PER_SECOND} the longest take is about 2.4 MB, far under
 * the server's 25 MB upload cap (`worker-engine/src/audio/audio-policy.ts`).
 */
export const MAX_PROMPT_RECORDING_SECONDS = 600;
/**
 * Speech-quality bitrate for the recorder (Opus in WebM on Chrome/Firefox, AAC in MP4 on Safari).
 * Without it the browser picks its own, often 128 kb/s or more, which quadruples the upload for
 * no gain in transcription quality.
 */
export const PROMPT_RECORDING_AUDIO_BITS_PER_SECOND = 32_000;
/** The last stretch of a take, when the timer turns to the warning color before the auto-stop. */
export const PROMPT_RECORDING_WARNING_SECONDS = 30;

/** `m:ss` for the recording timer — `0:07`, `2:05`, `10:00`. */
export function formatRecordingElapsed(elapsedSeconds: number): string {
  const seconds = Math.max(0, Math.floor(elapsedSeconds));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Seconds left before the recorder stops itself; never negative. */
export function recordingSecondsLeft(elapsedSeconds: number): number {
  return Math.max(0, MAX_PROMPT_RECORDING_SECONDS - Math.floor(elapsedSeconds));
}

/** True during the last {@link PROMPT_RECORDING_WARNING_SECONDS} of a take. */
export function isRecordingNearLimit(elapsedSeconds: number): boolean {
  return recordingSecondsLeft(elapsedSeconds) <= PROMPT_RECORDING_WARNING_SECONDS;
}
