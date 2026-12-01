import * as v from "valibot";
import { secureUuid } from "../utils/uuid";
import { request } from "./client";

export const AUDIO_TRANSCRIPTION_PATH = "/agent/audio/transcriptions";
/**
 * How long the composer waits for a transcript: the upload of the longest take (about 2.4 MB for
 * ten minutes, see `voice-recording-limits.ts`; ~50 s on a 400 kb/s mobile uplink) plus the
 * server's own Whisper budget (`DEFAULT_WHISPER_TIMEOUT_MS`, 90 s). It must stay longer than that
 * server budget, or the composer gives up on an answer that is still coming.
 */
export const AUDIO_TRANSCRIPTION_TIMEOUT_MS = 150_000;

const AudioTranscriptionResponseSchema = v.object({
  text: v.string(),
  model: v.literal("whisper-1"),
  durationSeconds: v.pipe(v.number(), v.minValue(0)),
});

export type AudioTranscriptionResponse = v.InferOutput<typeof AudioTranscriptionResponseSchema>;

export interface TranscribeAudioOptions {
  signal?: AbortSignal;
  /** Stable for this recording; callers may retain it if they explicitly retry. */
  idempotencyKey?: string;
  /** Dictation inside a project is billed to that project's team. */
  projectId?: string | null;
}

export async function transcribeAudio(
  audio: Blob,
  options: TranscribeAudioOptions = {},
): Promise<AudioTranscriptionResponse> {
  if (audio.size === 0) throw new Error("The recording was empty. Please try again.");
  const contentType = audio.type || "audio/webm";
  const path = options.projectId
    ? `${AUDIO_TRANSCRIPTION_PATH}?${new URLSearchParams({ project_id: options.projectId })}`
    : AUDIO_TRANSCRIPTION_PATH;
  return request<AudioTranscriptionResponse>(path, {
    method: "POST",
    body: audio,
    headers: {
      "Content-Type": contentType,
      "Idempotency-Key": options.idempotencyKey ?? secureUuid(),
    },
    timeout: AUDIO_TRANSCRIPTION_TIMEOUT_MS,
    retry: false,
    ...(options.signal ? { signal: options.signal } : {}),
    schema: AudioTranscriptionResponseSchema,
  });
}
