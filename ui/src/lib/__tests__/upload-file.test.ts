import { afterEach, describe, expect, test } from "bun:test";
import { describeUploadError } from "../upload-failure-report";
import {
  clampTransferProgress,
  nextChunkSpan,
  sha256Bytes,
  uploadFailureTrace,
  uploadFileToProject,
} from "../upload-file";
import { MAX_UPLOAD_BYTES } from "../upload-limits";

const originalFetch = globalThis.fetch;
const originalXhr = globalThis.XMLHttpRequest;
const originalCrypto = globalThis.crypto;
const originalSetTimeout = globalThis.setTimeout;
const originalDateNow = Date.now;
(globalThis as unknown as { localStorage: Storage }).localStorage = { getItem: () => "token" } as Storage;
afterEach(() => {
  globalThis.fetch = originalFetch;
  // `XMLHttpRequest` does not exist in this runtime when the module is imported,
  // so `originalXhr` is undefined and assigning it back DELETES whatever a test
  // that ran earlier had installed. Sentry's browser integration then trips over
  // `XMLHttpRequest.prototype` and takes an unrelated suite down with it. Only
  // restore a value that was actually there.
  if (originalXhr) globalThis.XMLHttpRequest = originalXhr;
  globalThis.crypto = originalCrypto;
  globalThis.setTimeout = originalSetTimeout;
  Date.now = originalDateNow;
});

describe("chunk upload math", () => {
  test("uses fixed sequential spans and a short final chunk", () => {
    expect(nextChunkSpan(0, 10, 4)).toEqual({ start: 0, end: 4 });
    expect(nextChunkSpan(8, 10, 4)).toEqual({ start: 8, end: 10 });
    expect(() => nextChunkSpan(11, 10, 4)).toThrow("invalid_chunk_span");
  });

  test("never presents transfer as ready before durable status", () => {
    expect(clampTransferProgress(100, 100)).toBe(99);
    expect(clampTransferProgress(150, 100)).toBe(99);
    expect(clampTransferProgress(-1, 100)).toBe(0);
  });
});

describe("chunk SHA-256", () => {
  test("matches standard vectors without SubtleCrypto, including padding boundaries", async () => {
    globalThis.crypto = {
      getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto),
    } as Crypto;
    const vectors: Array<[Uint8Array, string]> = [
      [new Uint8Array(), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
      [new TextEncoder().encode("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
      [new Uint8Array(55).fill(0x61), "9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318"],
      [new Uint8Array(56).fill(0x61), "b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a"],
      [new Uint8Array(64).fill(0x61), "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb"],
    ];

    for (const [bytes, expected] of vectors) expect(await sha256Bytes(bytes)).toBe(expected);
  });

  test("keeps WebCrypto as the preferred secure-context lane", async () => {
    let digestCalls = 0;
    globalThis.crypto = {
      subtle: {
        digest: async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
          digestCalls += 1;
          return originalCrypto.subtle.digest(algorithm, data);
        },
      } as SubtleCrypto,
    } as Crypto;

    await expect(sha256Bytes(new TextEncoder().encode("abc"))).resolves.toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(digestCalls).toBe(1);
  });
});

describe("shared chunk coordinator", () => {
  test("uploads with an exact SHA-256 digest when SubtleCrypto is unavailable", async () => {
    globalThis.crypto = {
      getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto),
    } as Crypto;
    let sent = false;
    let chunkDigest: string | undefined;
    class SuccessfulXhr {
      upload = {};
      status = 200;
      responseText = '{"acknowledged_bytes":3,"next_index":1,"next_offset":3,"state":"uploading"}';
      onload: (() => void) | null = null;
      onabort = null;
      onerror = null;
      open() {}
      setRequestHeader(name: string, value: string) {
        if (name === "X-Chunk-Sha256") chunkDigest = value;
      }
      abort() {}
      send() {
        sent = true;
        this.onload?.();
      }
    }
    globalThis.XMLHttpRequest = SuccessfulXhr as unknown as typeof XMLHttpRequest;
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("upload-init"))
        return Response.json({
          file_id: "f1",
          upload: { chunk_bytes: 3, next_index: 0, next_offset: 0, state: "uploading" },
        });
      if (init?.method === "POST") return Response.json({ state: "assembly_queued" }, { status: 202 });
      if (!sent) return Response.json({ state: "failed", next_index: 0, next_offset: 0 });
      return Response.json({
        state: "ready",
        acknowledged_bytes: 3,
        next_index: 1,
        next_offset: 3,
        file: { id: "ready-file" },
      });
    }) as typeof fetch;

    const result = await uploadFileToProject("p1", new File(["abc"], "a.txt", { type: "text/plain" }));

    expect(result.id).toBe("ready-file");
    expect(sent).toBe(true);
    expect(chunkDigest).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  test("retries from server next_offset, caps transfer, then verifies before ready", async () => {
    const events: string[] = [];
    const progress: number[] = [];
    const opened: Array<{ method: string; url: string }> = [];
    const headers: Array<[string, string]> = [];
    let xhrAttempt = 0;
    class FakeXhr {
      upload = { onprogress: null as ((event: ProgressEvent) => void) | null };
      status = 200;
      responseText = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open(method: string, url: string) {
        opened.push({ method, url });
      }
      setRequestHeader(name: string, value: string) {
        headers.push([name, value]);
      }
      abort() {
        this.onabort?.();
      }
      send(body: Blob) {
        xhrAttempt += 1;
        this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size } as ProgressEvent);
        if (xhrAttempt === 1) return this.onerror?.();
        const nextOffset = xhrAttempt === 2 ? 4 : 6;
        this.responseText = JSON.stringify({
          acknowledged_bytes: nextOffset,
          next_index: nextOffset === 4 ? 1 : 2,
          next_offset: nextOffset,
          state: "uploading",
        });
        this.onload?.();
      }
    }
    globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
    let statusRead = 0;
    globalThis.fetch = (async (url, init) => {
      const path = String(url);
      if (path.endsWith("/files/upload-init"))
        return Response.json({
          file_id: "f1",
          upload: { chunk_bytes: 4, next_index: 0, next_offset: 0, state: "uploading" },
        });
      if (init?.method === "POST") return Response.json({ state: "assembly_queued" }, { status: 202 });
      statusRead += 1;
      if (statusRead === 1)
        return Response.json({
          state: "uploading",
          acknowledged_bytes: 0,
          next_index: 0,
          next_offset: 0,
          retryable: true,
        });
      if (statusRead === 2) {
        events.push("polling");
        return Response.json({ state: "assembling", acknowledged_bytes: 6, next_index: 2, next_offset: 6 });
      }
      return Response.json({
        state: "ready",
        acknowledged_bytes: 6,
        next_index: 2,
        next_offset: 6,
        file: { id: "ready-file" },
      });
    }) as typeof fetch;
    const result = await uploadFileToProject("p1", new File(["abcdef"], "a.txt", { type: "text/plain" }), {
      onProgress: (loaded) => progress.push(loaded),
      onRetryFrom: (offset) => events.push(`retry:${offset}`),
      onVerifying: () => events.push("verifying"),
    });
    expect(result.id).toBe("ready-file");
    expect(events).toEqual(["retry:0", "verifying", "polling"]);
    expect(progress.every((value) => value <= 5)).toBe(true);
    expect(progress.at(-1)).toBe(5);
    expect(opened).toEqual([
      { method: "PUT", url: "/api/files/f1/upload-chunks/0" },
      { method: "PUT", url: "/api/files/f1/upload-chunks/0" },
      { method: "PUT", url: "/api/files/f1/upload-chunks/1" },
    ]);
    expect(headers.filter(([name]) => name === "Authorization")).toEqual([
      ["Authorization", "Bearer token"],
      ["Authorization", "Bearer token"],
      ["Authorization", "Bearer token"],
    ]);
    expect(headers.filter(([name]) => name === "X-Upload-Offset").map(([, value]) => value)).toEqual(["0", "0", "4"]);
    expect(
      headers.filter(([name]) => name === "X-Chunk-Sha256").every(([, value]) => /^[0-9a-f]{64}$/.test(value)),
    ).toBe(true);
  });

  test("bounds chunk retry attempts", async () => {
    let attempts = 0;
    class FailingXhr {
      upload = {};
      status = 0;
      responseText = "";
      onload = null;
      onabort = null;
      onerror: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      abort() {}
      send() {
        attempts += 1;
        this.onerror?.();
      }
    }
    globalThis.XMLHttpRequest = FailingXhr as unknown as typeof XMLHttpRequest;
    globalThis.fetch = (async (url) =>
      String(url).endsWith("upload-init")
        ? Response.json({
            file_id: "f1",
            upload: { chunk_bytes: 4, next_index: 0, next_offset: 0, state: "uploading" },
          })
        : Response.json({
            state: "uploading",
            acknowledged_bytes: 0,
            next_index: 0,
            next_offset: 0,
            retryable: true,
          })) as typeof fetch;
    await expect(uploadFileToProject("p1", new File(["abcd"], "a.txt", { type: "text/plain" }))).rejects.toThrow();
    expect(attempts).toBe(4);
  });

  test("exhausted retries cancel the existing session and wait for terminal state", async () => {
    let attempts = 0;
    let statusReads = 0;
    let cancellations = 0;
    class FailingXhr {
      upload = {};
      status = 0;
      responseText = "";
      onload = null;
      onabort = null;
      onerror: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      abort() {}
      send() {
        attempts += 1;
        this.onerror?.();
      }
    }
    globalThis.XMLHttpRequest = FailingXhr as unknown as typeof XMLHttpRequest;
    globalThis.setTimeout = ((callback: TimerHandler) => {
      if (typeof callback === "function") callback();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("upload-init"))
        return Response.json({
          file_id: "f1",
          upload: { chunk_bytes: 4, next_index: 0, next_offset: 0, state: "uploading" },
        });
      if (init?.method === "DELETE") {
        cancellations += 1;
        return Response.json({ state: "cancelling" }, { status: 202 });
      }
      statusReads += 1;
      return Response.json({
        state: statusReads >= 6 ? "cancelled" : "uploading",
        acknowledged_bytes: 0,
        next_index: 0,
        next_offset: 0,
        retryable: true,
      });
    }) as typeof fetch;

    let caught: unknown;
    try {
      await uploadFileToProject("p1", new File(["abcd"], "a.txt", { type: "text/plain" }));
    } catch (error) {
      caught = error;
    }
    expect(attempts).toBe(4);
    expect(cancellations).toBe(1);
    expect(caught).toBeInstanceOf(Error);
  });

  test("keeps polling a healthy assembly beyond two minutes without cancelling it", async () => {
    class SuccessfulXhr {
      upload = {};
      status = 200;
      responseText = '{"acknowledged_bytes":4,"next_index":1,"next_offset":4,"state":"uploading"}';
      onload: (() => void) | null = null;
      onabort = null;
      onerror = null;
      open() {}
      setRequestHeader() {}
      abort() {}
      send() {
        this.onload?.();
      }
    }
    globalThis.XMLHttpRequest = SuccessfulXhr as unknown as typeof XMLHttpRequest;
    let statusReads = 0;
    let cancellations = 0;
    let now = 1_000;
    Date.now = () => now;
    globalThis.setTimeout = ((callback: TimerHandler) => {
      if (typeof callback === "function") callback();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("upload-init"))
        return Response.json({
          file_id: "f1",
          upload: { chunk_bytes: 4, next_index: 0, next_offset: 0, state: "uploading" },
        });
      if (init?.method === "POST") return Response.json({ state: "assembly_queued" }, { status: 202 });
      if (init?.method === "DELETE") {
        cancellations += 1;
        return Response.json({ state: "cancelling" }, { status: 202 });
      }
      statusReads += 1;
      if (statusReads === 1) {
        now = 122_000;
        return Response.json({ state: "assembling", acknowledged_bytes: 4, next_index: 1, next_offset: 4 });
      }
      if (statusReads === 2)
        return Response.json({ state: "assembling", acknowledged_bytes: 4, next_index: 1, next_offset: 4 });
      return Response.json({
        state: "ready",
        acknowledged_bytes: 4,
        next_index: 1,
        next_offset: 4,
        file: { id: "ready-file" },
      });
    }) as typeof fetch;

    const file = await uploadFileToProject("p1", new File(["abcd"], "a.txt", { type: "text/plain" }));
    expect(file.id).toBe("ready-file");
    expect(statusReads).toBe(3);
    expect(cancellations).toBe(0);
  });

  test("honors bounded Retry-After on 429 and resumes from the acknowledged cursor", async () => {
    const offsets: string[] = [];
    const delays: number[] = [];
    let attempt = 0;
    class RateLimitedXhr {
      upload = {};
      status = 200;
      responseText = "";
      onload: (() => void) | null = null;
      onabort = null;
      onerror = null;
      open() {}
      setRequestHeader(name: string, value: string) {
        if (name === "X-Upload-Offset") offsets.push(value);
      }
      getResponseHeader(name: string) {
        return name.toLowerCase() === "retry-after" && attempt === 1 ? "99" : null;
      }
      abort() {}
      send() {
        attempt += 1;
        if (attempt === 1) {
          this.status = 429;
          this.responseText = '{"error":"rate_limited"}';
        } else {
          this.status = 200;
          this.responseText = '{"acknowledged_bytes":4,"next_index":1,"next_offset":4,"state":"uploading"}';
        }
        this.onload?.();
      }
    }
    globalThis.XMLHttpRequest = RateLimitedXhr as unknown as typeof XMLHttpRequest;
    globalThis.setTimeout = ((callback: TimerHandler, ms?: number) => {
      delays.push(ms ?? 0);
      if (typeof callback === "function") callback();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    let statusReads = 0;
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("upload-init"))
        return Response.json({
          file_id: "f1",
          upload: { chunk_bytes: 4, next_index: 0, next_offset: 0, state: "uploading" },
        });
      if (init?.method === "POST") return Response.json({ state: "assembly_queued" }, { status: 202 });
      statusReads += 1;
      if (statusReads === 1)
        return Response.json({
          state: "uploading",
          acknowledged_bytes: 0,
          next_index: 0,
          next_offset: 0,
          retryable: true,
        });
      return Response.json({
        state: "ready",
        acknowledged_bytes: 4,
        next_index: 1,
        next_offset: 4,
        file: { id: "ready-file" },
      });
    }) as typeof fetch;

    const file = await uploadFileToProject("p1", new File(["abcd"], "a.txt", { type: "text/plain" }));
    expect(file.id).toBe("ready-file");
    expect(offsets).toEqual(["0", "0"]);
    expect(delays).toContain(5_000);
  });

  test("reports a bounded honest unsettled result when cancellation cannot be confirmed", async () => {
    let statusReads = 0;
    let cancellations = 0;
    class FailingXhr {
      upload = {};
      status = 0;
      responseText = "";
      onload = null;
      onabort = null;
      onerror: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      abort() {}
      send() {
        this.onerror?.();
      }
    }
    globalThis.XMLHttpRequest = FailingXhr as unknown as typeof XMLHttpRequest;
    globalThis.setTimeout = ((callback: TimerHandler) => {
      if (typeof callback === "function") callback();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("upload-init"))
        return Response.json({
          file_id: "f1",
          upload: { chunk_bytes: 4, next_index: 0, next_offset: 0, state: "uploading" },
        });
      if (init?.method === "DELETE") {
        cancellations += 1;
        throw new Error("cancel unavailable");
      }
      statusReads += 1;
      if (statusReads === 1)
        return Response.json({
          state: "uploading",
          acknowledged_bytes: 0,
          next_index: 0,
          next_offset: 0,
          retryable: false,
        });
      if (statusReads === 2)
        return Response.json({
          state: "uploading",
          acknowledged_bytes: 0,
          next_index: 0,
          next_offset: 0,
        });
      throw new Error("status unavailable");
    }) as typeof fetch;

    let caught: unknown;
    try {
      await uploadFileToProject("p1", new File(["abcd"], "a.txt", { type: "text/plain" }));
    } catch (error) {
      caught = error;
    }
    expect(cancellations).toBe(3);
    expect(statusReads).toBeLessThanOrEqual(8);
    expect(caught).toBeInstanceOf(Error);
  });

  test("aborts the active XHR and ignores its late completion", async () => {
    let xhr: HoldingXhr | undefined;
    class HoldingXhr {
      upload = { onprogress: null as ((event: ProgressEvent) => void) | null };
      status = 200;
      responseText = '{"acknowledged_bytes":4,"next_index":1,"next_offset":4,"state":"uploading"}';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      constructor() {
        xhr = this;
      }
      open() {}
      setRequestHeader() {}
      send() {}
      abort() {
        this.onabort?.();
      }
    }
    globalThis.XMLHttpRequest = HoldingXhr as unknown as typeof XMLHttpRequest;
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("upload-init"))
        return Response.json({
          file_id: "f1",
          upload: { chunk_bytes: 4, next_index: 0, next_offset: 0, state: "uploading" },
        });
      if (init?.method === "DELETE") return Response.json({ state: "cancelling" }, { status: 202 });
      throw new Error("unexpected late request");
    }) as typeof fetch;
    const controller = new AbortController();
    let verifying = false;
    const pending = uploadFileToProject("p1", new File(["abcd"], "a.txt", { type: "text/plain" }), {
      signal: controller.signal,
      onVerifying: () => {
        verifying = true;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");
    xhr?.onload?.();
    expect(verifying).toBe(false);
  });
});

describe("failure trace", () => {
  test("a file the browser cannot type stops at the client check, before any request", async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      return Response.json({});
    }) as unknown as typeof fetch;
    const error = await uploadFileToProject("p1", new File(["abcd"], "README", { type: "" })).catch((e: unknown) => e);
    expect(requests).toBe(0);
    expect(uploadFailureTrace(error)).toMatchObject({ stage: "client_check", fileId: null });
  });

  test("a file over the 2 GB ceiling is a size refusal at the client check, before any request", async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      return Response.json({});
    }) as unknown as typeof fetch;
    const huge = new File(["a"], "screen-recording.mov", { type: "video/quicktime" });
    Object.defineProperty(huge, "size", { value: MAX_UPLOAD_BYTES + 1 });
    const error = await uploadFileToProject("p1", huge).catch((e: unknown) => e);
    expect(requests).toBe(0);
    expect(uploadFailureTrace(error)).toMatchObject({ stage: "client_check", fileId: null });
    expect(describeUploadError(error)).toEqual({ reason: "file_too_large", refused: true, httpStatus: null });
  });

  test("a refused upload-init carries the idempotency key the worker reports it under", async () => {
    let sentKey: unknown;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      sentKey = (JSON.parse(String(init?.body)) as { idempotency_key?: unknown }).idempotency_key;
      return Response.json({ error: "unsupported_media_type" }, { status: 415 });
    }) as unknown as typeof fetch;
    const error = await uploadFileToProject("p1", new File(["abcd"], "a.txt", { type: "text/plain" })).catch(
      (e: unknown) => e,
    );
    expect(typeof sentKey).toBe("string");
    expect(uploadFailureTrace(error)).toEqual({ stage: "upload_init", attemptId: sentKey as string, fileId: null });
  });

  test("a chunk that never gets through names the chunk step and the file", async () => {
    class FailingXhr {
      upload = {};
      status = 0;
      responseText = "";
      onload = null;
      onabort = null;
      onerror: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      abort() {}
      send() {
        this.onerror?.();
      }
    }
    globalThis.XMLHttpRequest = FailingXhr as unknown as typeof XMLHttpRequest;
    globalThis.fetch = (async (url) =>
      String(url).endsWith("upload-init")
        ? Response.json({
            file_id: "f1",
            upload: { chunk_bytes: 4, next_index: 0, next_offset: 0, state: "uploading" },
          })
        : Response.json({
            state: "uploading",
            acknowledged_bytes: 0,
            next_index: 0,
            next_offset: 0,
            retryable: false,
          })) as typeof fetch;
    const error = await uploadFileToProject("p1", new File(["abcd"], "a.txt", { type: "text/plain" })).catch(
      (e: unknown) => e,
    );
    expect(uploadFailureTrace(error)).toMatchObject({ stage: "chunk_put", fileId: "f1" });
  });

  test("a chunk the worker refuses for a checksum mismatch is a protocol fault, not a file refusal", async () => {
    class ChecksumRefusingXhr {
      upload = {};
      status = 422;
      responseText = '{"error":"chunk_checksum_mismatch"}';
      onload: (() => void) | null = null;
      onabort = null;
      onerror = null;
      open() {}
      setRequestHeader() {}
      getResponseHeader() {
        return null;
      }
      abort() {}
      send() {
        this.onload?.();
      }
    }
    globalThis.XMLHttpRequest = ChecksumRefusingXhr as unknown as typeof XMLHttpRequest;
    globalThis.fetch = (async (url) =>
      String(url).endsWith("upload-init")
        ? Response.json({
            file_id: "f1",
            upload: { chunk_bytes: 4, next_index: 0, next_offset: 0, state: "uploading" },
          })
        : Response.json({
            state: "uploading",
            acknowledged_bytes: 0,
            next_index: 0,
            next_offset: 0,
            retryable: false,
          })) as typeof fetch;
    const error = await uploadFileToProject("p1", new File(["abcd"], "a.txt", { type: "text/plain" })).catch(
      (e: unknown) => e,
    );
    const trace = uploadFailureTrace(error);
    expect(trace?.stage).toBe("chunk_put");
    expect(describeUploadError(error, trace?.stage)).toEqual({
      reason: "chunk_checksum_mismatch",
      refused: false,
      httpStatus: 422,
    });
  });

  test("any other error has no trace", () => {
    expect(uploadFailureTrace(new Error("x"))).toBeNull();
    expect(uploadFailureTrace("x")).toBeNull();
  });
});
