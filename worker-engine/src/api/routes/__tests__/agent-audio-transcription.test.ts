import { describe, expect, mock, setSystemTime, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { DEFAULT_WHISPER_TIMEOUT_MS } from "@/audio/openai-whisper.ts";
import { createRedisIdempotencyLock } from "@/audio/redis-idempotency-lock.ts";
import {
  type AudioTranscriptionHandlerDeps,
  createAgentAudioTranscriptionHandler,
} from "../agent-audio-transcription.ts";

const ctx: AuthContext = {
  userId: "user-1",
  email: "user@example.com",
  name: "User",
  userRole: "user",
  sessionToken: "session-token",
  teamId: "team-1",
  teamName: "Team",
  teamRole: "member",
};
const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00]);

function request(key = "audio-1", body: Uint8Array = webm, contentType = "audio/webm", query = "") {
  return new Request(`http://test/agent/audio/transcriptions${query}`, {
    method: "POST",
    headers: { "Content-Type": contentType, "Idempotency-Key": key },
    body: new Blob([body.slice().buffer as ArrayBuffer]),
  });
}

function createDeps(overrides: Partial<AudioTranscriptionHandlerDeps> = {}) {
  const store = new Map<string, { transcript: string; durationSeconds: number; costUsd: number }>();
  return {
    pool: { query: mock(async () => ({ rows: [] })) } as unknown as AudioTranscriptionHandlerDeps["pool"],
    getApiKey: () => "test-openai-key",
    checkQuota: mock(async () => ({ allowed: true })),
    usageStore: {
      findStandaloneAudioTranscriptionUsage: mock(
        async ({ idempotencyKey }: { idempotencyKey: string }) => store.get(idempotencyKey) ?? null,
      ),
      insertStandaloneAudioTranscriptionUsage: mock(
        async (input: {
          userId: string;
          teamId: string | null;
          idempotencyKey: string;
          transcript: string;
          durationSeconds: number;
          costUsd: number;
        }): Promise<{ transcript: string; durationSeconds: number; costUsd: number } | null> => {
          const value = {
            transcript: input.transcript,
            durationSeconds: input.durationSeconds,
            costUsd: input.costUsd,
          };
          store.set(input.idempotencyKey, value);
          return value;
        },
      ),
    },
    lock: { runExclusive: async <T>(_key: string, fn: () => Promise<T>) => fn() },
    transcribe: mock(async () => ({ text: "Hello world", durationSeconds: 30, language: "english" })),
    ...overrides,
  };
}

describe("createAgentAudioTranscriptionHandler", () => {
  test("checks quota before the provider, records exact cost, and returns snake_case", async () => {
    const order: string[] = [];
    const deps = createDeps({
      checkQuota: mock(async () => {
        order.push("quota");
        return { allowed: true };
      }),
      transcribe: mock(async () => {
        order.push("provider");
        return { text: "Hello world", durationSeconds: 30, language: "english" };
      }),
    });
    const handler = createAgentAudioTranscriptionHandler(deps);

    const response = await handler(request(), ctx);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      text: "Hello world",
      duration_seconds: 30,
      language: "english",
      model: "whisper-1",
      idempotency_replay: false,
    });
    expect(order).toEqual(["quota", "provider"]);
    expect(deps.usageStore.insertStandaloneAudioTranscriptionUsage).toHaveBeenCalledWith({
      userId: "user-1",
      teamId: "team-1",
      idempotencyKey: "audio-1",
      transcript: "Hello world",
      durationSeconds: 30,
      costUsd: 0.003,
    });
  });

  test("durably replays before quota and provider calls", async () => {
    const deps = createDeps();
    await deps.usageStore.insertStandaloneAudioTranscriptionUsage({
      userId: ctx.userId,
      teamId: ctx.teamId,
      idempotencyKey: "audio-1",
      transcript: "Already stored",
      durationSeconds: 4,
      costUsd: 0.0004,
    });
    const response = await createAgentAudioTranscriptionHandler(deps)(request(), ctx);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ text: "Already stored", idempotency_replay: true });
    expect(deps.checkQuota).not.toHaveBeenCalled();
    expect(deps.transcribe).not.toHaveBeenCalled();
  });

  test("finishes durable accounting after the client disconnects during provider work", async () => {
    const controller = new AbortController();
    let finishProvider: (() => void) | undefined;
    const providerStarted = Promise.withResolvers<void>();
    const deps = createDeps({
      transcribe: mock(async (input) => {
        expect(input.signal).toBeUndefined();
        providerStarted.resolve();
        await new Promise<void>((resolve) => {
          finishProvider = resolve;
        });
        return { text: "Accounted after disconnect", durationSeconds: 12, language: "english" };
      }),
    });
    const disconnectedRequest = new Request(request(), { signal: controller.signal });

    const responsePromise = createAgentAudioTranscriptionHandler(deps)(disconnectedRequest, ctx);
    await providerStarted.promise;
    controller.abort();
    finishProvider?.();
    const response = await responsePromise;

    expect(response.status).toBe(200);
    expect(deps.usageStore.insertStandaloneAudioTranscriptionUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: ctx.userId,
        idempotencyKey: "audio-1",
        transcript: "Accounted after disconnect",
      }),
    );
  });

  test("re-checks durable usage inside the distributed lock", async () => {
    const deps = createDeps();
    deps.lock = {
      runExclusive: async <T>(_key: string, fn: () => Promise<T>) => {
        await deps.usageStore.insertStandaloneAudioTranscriptionUsage({
          userId: ctx.userId,
          teamId: ctx.teamId,
          idempotencyKey: "audio-1",
          transcript: "Concurrent result",
          durationSeconds: 5,
          costUsd: 0.0005,
        });
        return fn();
      },
    };
    const response = await createAgentAudioTranscriptionHandler(deps)(request(), ctx);

    expect(await response.json()).toMatchObject({ text: "Concurrent result", idempotency_replay: true });
    expect(deps.transcribe).not.toHaveBeenCalled();
  });

  test("scopes the distributed lock to the same user and idempotency key as durable storage", async () => {
    const lockKeys: string[] = [];
    const deps = createDeps({
      lock: {
        runExclusive: async <T>(key: string, fn: () => Promise<T>) => {
          lockKeys.push(key);
          return fn();
        },
      },
    });

    await createAgentAudioTranscriptionHandler(deps)(request("shared-client-key"), ctx);

    expect(lockKeys).toEqual([`${ctx.userId}:shared-client-key`]);
    expect(deps.usageStore.findStandaloneAudioTranscriptionUsage).toHaveBeenCalledWith({
      userId: ctx.userId,
      idempotencyKey: "shared-client-key",
    });
  });

  test("returns a controlled error when quota is exhausted", async () => {
    const deps = createDeps({ checkQuota: mock(async () => ({ allowed: false })) });
    await expect(createAgentAudioTranscriptionHandler(deps)(request(), ctx)).rejects.toMatchObject({
      code: "BILLING_QUOTA_EXCEEDED",
      statusCode: 402,
    });
    expect(deps.transcribe).not.toHaveBeenCalled();
  });

  test("requires a bounded idempotency key", async () => {
    const deps = createDeps();
    await expect(createAgentAudioTranscriptionHandler(deps)(request(""), ctx)).rejects.toThrow("Idempotency-Key");
    await expect(createAgentAudioTranscriptionHandler(deps)(request("x".repeat(201)), ctx)).rejects.toThrow(
      "Idempotency-Key",
    );
  });

  test("returns a controlled missing-key error without calling upstream", async () => {
    const deps = createDeps({ getApiKey: () => "" });
    await expect(createAgentAudioTranscriptionHandler(deps)(request(), ctx)).rejects.toMatchObject({
      code: "AUDIO_TRANSCRIPTION_NOT_CONFIGURED",
      statusCode: 503,
    });
    expect(deps.transcribe).not.toHaveBeenCalled();
  });

  test("rejects a streamed body that exceeds the limit without Content-Length", async () => {
    const deps = createDeps();
    const chunk = new Uint8Array(1024 * 1024);
    chunk.set(webm);
    let emitted = 0;
    const streamedRequest = new Request("http://test/agent/audio/transcriptions", {
      method: "POST",
      headers: { "Content-Type": "audio/webm", "Idempotency-Key": "streamed-audio" },
      body: new ReadableStream({
        pull(controller) {
          controller.enqueue(chunk);
          emitted += 1;
          if (emitted === 26) controller.close();
        },
      }),
    });

    await expect(createAgentAudioTranscriptionHandler(deps)(streamedRequest, ctx)).rejects.toMatchObject({
      code: "AUDIO_TRANSCRIPTION_TOO_LARGE",
      statusCode: 413,
    });
    expect(deps.transcribe).not.toHaveBeenCalled();
  });

  test("does not hide a failed usage insert", async () => {
    const deps = createDeps();
    deps.usageStore.insertStandaloneAudioTranscriptionUsage = mock(async () => null);
    await expect(createAgentAudioTranscriptionHandler(deps)(request(), ctx)).rejects.toMatchObject({
      code: "AUDIO_TRANSCRIPTION_USAGE_RECORD_FAILED",
      statusCode: 500,
    });
  });
});

describe("project-scoped audio transcription", () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const projectTeamId = "22222222-2222-4222-8222-222222222222";

  function projectPool(
    collaboratorRole: "editor" | "viewer" | null,
    payerTeamId: string | null = projectTeamId,
  ): AudioTranscriptionHandlerDeps["pool"] {
    return {
      query: mock(async (sql: string) => {
        if (sql.includes("project_payer_team_id(")) return { rows: [{ team_id: payerTeamId }] };
        if (sql.includes("FROM projects")) {
          return {
            rows: [
              { team_id: projectTeamId, visibility: "private", default_access: "view", created_by: "client-owner" },
            ],
          };
        }
        if (sql.includes("FROM project_collaborators")) {
          return { rows: collaboratorRole ? [{ role: collaboratorRole }] : [] };
        }
        // The collaborator still belongs to the project's team while working from their own.
        if (sql.includes("AS has_project_team_membership")) {
          return { rows: [{ has_project_team_membership: true, has_task_as_creator: false }] };
        }
        return { rows: [{ exists: false }] };
      }),
    } as unknown as AudioTranscriptionHandlerDeps["pool"];
  }

  test("a cross-team editor is quota-checked and billed on the project's team", async () => {
    const deps = createDeps({ pool: projectPool("editor") });
    const handler = createAgentAudioTranscriptionHandler(deps);

    const response = await handler(request("audio-1", webm, "audio/webm", `?project_id=${projectId}`), ctx);

    expect(response.status).toBe(200);
    expect(deps.checkQuota).toHaveBeenCalledWith(ctx.userId, projectTeamId);
    expect(deps.usageStore.insertStandaloneAudioTranscriptionUsage).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: projectTeamId }),
    );
  });

  test("the person's project payer is quota-checked and billed, and none means their own account", async () => {
    // The payer rule itself runs on a real database: talent-turn-billing.db.test.ts and migration 429's test.
    const adminTeamId = "33333333-3333-4333-8333-333333333333";
    for (const payer of [adminTeamId, null]) {
      const deps = createDeps({ pool: projectPool("editor", payer) });
      const handler = createAgentAudioTranscriptionHandler(deps);

      const response = await handler(request("audio-1", webm, "audio/webm", `?project_id=${projectId}`), ctx);

      expect(response.status).toBe(200);
      expect(deps.checkQuota).toHaveBeenCalledWith(ctx.userId, payer);
      expect(deps.usageStore.insertStandaloneAudioTranscriptionUsage).toHaveBeenCalledWith(
        expect.objectContaining({ teamId: payer }),
      );
    }
  });

  test("a caller who cannot edit the project gets 404 before quota or provider work", async () => {
    const deps = createDeps({ pool: projectPool("viewer") });
    const handler = createAgentAudioTranscriptionHandler(deps);

    await expect(handler(request("audio-1", webm, "audio/webm", `?project_id=${projectId}`), ctx)).rejects.toThrow(
      "not_found",
    );
    expect(deps.checkQuota).not.toHaveBeenCalled();
    expect(deps.transcribe).not.toHaveBeenCalled();
  });

  test("rejects a malformed project_id at the boundary", async () => {
    const deps = createDeps();
    const handler = createAgentAudioTranscriptionHandler(deps);

    await expect(handler(request("audio-1", webm, "audio/webm", "?project_id=nope"), ctx)).rejects.toThrow(
      "project_id must be a valid UUID",
    );
    expect(deps.pool.query).not.toHaveBeenCalled();
  });

  test("without project_id the caller's own team is used and no project is looked up", async () => {
    const deps = createDeps();
    const handler = createAgentAudioTranscriptionHandler(deps);

    await handler(request(), ctx);

    expect(deps.checkQuota).toHaveBeenCalledWith(ctx.userId, ctx.teamId);
    expect(deps.pool.query).not.toHaveBeenCalled();
  });
});

describe("a retry of the same recording during a slow provider call", () => {
  test("waits for the first call and returns its result, never paying the provider twice", async () => {
    // Redis with real lease expiry on the (mocked) clock: a lease that ran out lets the retry in.
    const leases = new Map<string, { token: string; expiresAt: number }>();
    const redis = {
      set: async (key: string, token: string, _px: string, ttlMs: number, _nx: string) => {
        const held = leases.get(key);
        if (held && held.expiresAt > Date.now()) return null;
        leases.set(key, { token, expiresAt: Date.now() + ttlMs });
        return "OK";
      },
      eval: async (_script: string, _keys: number, key: string, token: string) => {
        if (leases.get(key)?.token !== token) return 0;
        leases.delete(key);
        return 1;
      },
    };
    let finishProvider!: () => void;
    const providerDone = new Promise<void>((resolve) => {
      finishProvider = resolve;
    });
    const transcribe = mock(async () => {
      await providerDone;
      return { text: "Hello world", durationSeconds: 110, language: "english" };
    });
    const deps = createDeps({
      lock: createRedisIdempotencyLock(redis as never, { retryDelayMs: 5 }),
      transcribe,
    });
    const handler = createAgentAudioTranscriptionHandler(deps);
    const start = Date.now();
    try {
      setSystemTime(new Date(start));
      const first = handler(request("recording-1"), ctx);
      while (transcribe.mock.calls.length === 0) await Bun.sleep(1);

      // The retry arrives a second in, and is still waiting when the provider is one second short
      // of its own timeout: the lease must not have run out, and the retry must not have given up.
      setSystemTime(new Date(start + 1_000));
      const retry = handler(request("recording-1"), ctx);
      await Bun.sleep(30);
      setSystemTime(new Date(start + DEFAULT_WHISPER_TIMEOUT_MS - 1_000));
      await Bun.sleep(30);
      expect(transcribe).toHaveBeenCalledTimes(1);

      finishProvider();
      const [firstResponse, retryResponse] = await Promise.all([first, retry]);

      expect(transcribe).toHaveBeenCalledTimes(1);
      expect(firstResponse.status).toBe(200);
      expect(retryResponse.status).toBe(200);
      expect(await retryResponse.json()).toMatchObject({ text: "Hello world", idempotency_replay: true });
    } finally {
      setSystemTime();
    }
  });
});
