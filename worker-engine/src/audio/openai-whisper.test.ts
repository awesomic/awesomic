import { describe, expect, mock, test } from "bun:test";
import { transcribeWithWhisper, WHISPER_MODEL } from "./openai-whisper.ts";

const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00]);

describe("transcribeWithWhisper", () => {
  test("sends whisper-1 with verbose_json and parses duration", async () => {
    let request: Request | undefined;
    const fetchImpl = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      request = new Request(input, init);
      return Response.json({ text: "Hello world", duration: 2.5, language: "english" });
    });

    const result = await transcribeWithWhisper({
      apiKey: "test-openai-key",
      bytes: webm,
      extension: "webm",
      mimeType: "audio/webm",
      fetchImpl,
    });

    expect(result).toEqual({ text: "Hello world", durationSeconds: 2.5, language: "english" });
    expect(request?.headers.get("Authorization")).toBe("Bearer test-openai-key");
    const form = await request?.formData();
    expect(form?.get("model")).toBe(WHISPER_MODEL);
    expect(form?.get("response_format")).toBe("verbose_json");
    expect((form?.get("file") as File).name).toBe("recording.webm");
  });

  test("maps provider failures to a controlled upstream error", async () => {
    await expect(
      transcribeWithWhisper({
        apiKey: "test-openai-key",
        bytes: webm,
        extension: "webm",
        mimeType: "audio/webm",
        fetchImpl: async () => Response.json({ error: { message: "secret provider detail" } }, { status: 429 }),
      }),
    ).rejects.toMatchObject({ code: "AUDIO_TRANSCRIPTION_UPSTREAM", statusCode: 502 });
  });

  test("rejects a malformed successful verbose_json response as an upstream error", async () => {
    await expect(
      transcribeWithWhisper({
        apiKey: "test-openai-key",
        bytes: webm,
        extension: "webm",
        mimeType: "audio/webm",
        fetchImpl: async () => Response.json({ text: "Hello world", duration: null, language: "english" }),
      }),
    ).rejects.toMatchObject({ code: "AUDIO_TRANSCRIPTION_UPSTREAM", statusCode: 502 });
  });

  test("maps aborts to a controlled timeout", async () => {
    await expect(
      transcribeWithWhisper({
        apiKey: "test-openai-key",
        bytes: webm,
        extension: "webm",
        mimeType: "audio/webm",
        timeoutMs: 1,
        fetchImpl: (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          }),
      }),
    ).rejects.toMatchObject({ code: "AUDIO_TRANSCRIPTION_TIMEOUT", statusCode: 504 });
  });

  test("aborts the provider request when the caller disconnects", async () => {
    const caller = new AbortController();
    const pending = transcribeWithWhisper({
      apiKey: "test-openai-key",
      bytes: webm,
      extension: "webm",
      mimeType: "audio/webm",
      signal: caller.signal,
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    });
    caller.abort();
    await expect(pending).rejects.toMatchObject({ code: "AUDIO_TRANSCRIPTION_ABORTED", statusCode: 499 });
  });
});
