import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import * as sonnerModule from "sonner";
import { DEFAULT_WHISPER_TIMEOUT_MS } from "../../../../worker-engine/src/audio/openai-whisper.ts";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { AUDIO_TRANSCRIPTION_PATH, AUDIO_TRANSCRIPTION_TIMEOUT_MS, transcribeAudio } from "../audio-transcription";

installStoragePolyfills();
const realSonnerModule = { ...sonnerModule };
mock.module("sonner", () => ({ toast: { info: () => undefined } }));

const originalFetch = globalThis.fetch;
const captures: Array<{ url: string; init?: RequestInit }> = [];

beforeEach(() => {
  captures.length = 0;
  globalThis.fetch = mock((url: string, init?: RequestInit) => {
    captures.push({ url, init });
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ text: "Build it", model: "whisper-1", duration_seconds: 1.5 }),
    } as Response);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  mock.module("sonner", () => realSonnerModule);
});

describe("transcribeAudio", () => {
  it("posts the raw audio once with its MIME type and idempotency key", async () => {
    const audio = new Blob(["audio"], { type: "audio/webm;codecs=opus" });
    const controller = new AbortController();

    const result = await transcribeAudio(audio, { signal: controller.signal, idempotencyKey: "recording-1" });

    expect(AUDIO_TRANSCRIPTION_PATH).toBe("/agent/audio/transcriptions");
    expect(result).toEqual({ text: "Build it", model: "whisper-1", durationSeconds: 1.5 });
    expect(captures).toHaveLength(1);
    expect(captures[0]?.url).toBe(`/api${AUDIO_TRANSCRIPTION_PATH}`);
    expect(captures[0]?.init?.body).toBe(audio);
    expect(captures[0]?.init?.signal?.aborted).toBe(false);
    expect(captures[0]?.init?.headers).toMatchObject({
      "Content-Type": "audio/webm;codecs=opus",
      "Idempotency-Key": "recording-1",
    });
  });

  it("scopes the request to the project so its team is quota-checked", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";

    await transcribeAudio(new Blob(["audio"], { type: "audio/webm" }), { projectId });

    expect(captures[0]?.url).toBe(`/api${AUDIO_TRANSCRIPTION_PATH}?project_id=${projectId}`);
  });

  it("omits project_id outside a project", async () => {
    await transcribeAudio(new Blob(["audio"], { type: "audio/webm" }), { projectId: null });

    expect(captures[0]?.url).toBe(`/api${AUDIO_TRANSCRIPTION_PATH}`);
  });

  it("rejects an empty recording without a request", async () => {
    await expect(transcribeAudio(new Blob([]))).rejects.toThrow("recording was empty");
    expect(captures).toHaveLength(0);
  });
});

describe("transcription timeouts", () => {
  it("waits longer than the server's own Whisper budget, so a slow answer still lands", () => {
    expect(AUDIO_TRANSCRIPTION_TIMEOUT_MS).toBe(150_000);
    expect(DEFAULT_WHISPER_TIMEOUT_MS).toBeLessThan(AUDIO_TRANSCRIPTION_TIMEOUT_MS);
  });
});
