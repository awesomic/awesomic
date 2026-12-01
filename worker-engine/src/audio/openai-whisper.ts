import { WorkerError } from "@/shared/index.ts";

export const WHISPER_MODEL = "whisper-1";
export const WHISPER_COST_USD_PER_MINUTE = 0.006;
/**
 * How long one Whisper call may take. A recording is up to 10 minutes
 * (`ui/src/components/prompt/voice-recording-limits.ts`), and at 30 s the slow calls of 2-minute
 * recordings already timed out. The real ceiling is the edge in front of the worker: Cloudflare
 * answers 524 when the origin is silent for 100 s, so a longer budget here would only trade this
 * error for that one. 90 s leaves room under 100 s for the lookups and the usage insert; the
 * composer waits longer (`AUDIO_TRANSCRIPTION_TIMEOUT_MS` in `ui/src/api/audio-transcription.ts`)
 * to cover the upload, and the idempotency lease and wait in `redis-idempotency-lock.ts` are
 * derived from this value.
 */
export const DEFAULT_WHISPER_TIMEOUT_MS = 90_000;
const OPENAI_TRANSCRIPTIONS_URL = "https://api.openai.com/v1/audio/transcriptions";

export interface WhisperTranscription {
  text: string;
  durationSeconds: number;
  language: string | null;
}

export type WhisperFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface WhisperVerboseJson {
  text: string;
  duration: number;
  language?: string;
}

function parseVerboseJson(value: unknown): WhisperVerboseJson {
  if (!value || typeof value !== "object") throw new Error("response was not an object");
  const response = value as Record<string, unknown>;
  if (typeof response.text !== "string" || response.text.trim() === "") {
    throw new Error("response text was missing");
  }
  if (typeof response.duration !== "number" || !Number.isFinite(response.duration) || response.duration < 0) {
    throw new Error("response duration was invalid");
  }
  if (response.language !== undefined && typeof response.language !== "string") {
    throw new Error("response language was invalid");
  }
  return {
    text: response.text,
    duration: response.duration,
    language: response.language as string | undefined,
  };
}

export async function transcribeWithWhisper(input: {
  apiKey: string;
  bytes: Uint8Array;
  extension: string;
  mimeType: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: WhisperFetch;
}): Promise<WhisperTranscription> {
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort();
  input.signal?.addEventListener("abort", abortFromCaller, { once: true });
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs ?? DEFAULT_WHISPER_TIMEOUT_MS);
  try {
    const form = new FormData();
    const fileBytes = new ArrayBuffer(input.bytes.byteLength);
    new Uint8Array(fileBytes).set(input.bytes);
    form.set("file", new File([fileBytes], `recording.${input.extension}`, { type: input.mimeType }));
    form.set("model", WHISPER_MODEL);
    form.set("response_format", "verbose_json");

    const response = await (input.fetchImpl ?? fetch)(OPENAI_TRANSCRIPTIONS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${input.apiKey}` },
      body: form,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new WorkerError("Audio transcription provider rejected the request", "AUDIO_TRANSCRIPTION_UPSTREAM", 502);
    }

    let parsed: WhisperVerboseJson;
    try {
      parsed = parseVerboseJson(await response.json());
    } catch {
      throw new WorkerError(
        "Audio transcription provider returned an invalid response",
        "AUDIO_TRANSCRIPTION_UPSTREAM",
        502,
      );
    }
    return {
      text: parsed.text,
      durationSeconds: parsed.duration,
      language: parsed.language ?? null,
    };
  } catch (error) {
    if (error instanceof WorkerError) throw error;
    if (error instanceof Error && error.name === "AbortError") {
      if (input.signal?.aborted) {
        throw new WorkerError("Audio transcription was cancelled", "AUDIO_TRANSCRIPTION_ABORTED", 499);
      }
      throw new WorkerError("Audio transcription timed out", "AUDIO_TRANSCRIPTION_TIMEOUT", 504);
    }
    throw new WorkerError("Audio transcription provider is unavailable", "AUDIO_TRANSCRIPTION_UPSTREAM", 502);
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener("abort", abortFromCaller);
  }
}
