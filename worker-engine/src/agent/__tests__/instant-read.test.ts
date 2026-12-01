import { describe, expect, mock, test } from "bun:test";
import { TokenUsagePersistenceError } from "../../monitoring/cost-aggregator.ts";
import { REQUEST_TOKEN_PRICING } from "../../monitoring/token-usage-attempt.ts";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
import {
  buildInstantReadPrompt,
  canRunNativeInstantRead,
  createInstantReadRunner,
  generateInstantRead,
  INSTANT_READ_CLAIM_NAMESPACE,
  INSTANT_READ_MAX_CHARS,
  INSTANT_READ_MAX_OUTPUT_TOKENS,
  INSTANT_READ_MAX_PROJECT_NAME_CHARS,
  INSTANT_READ_MODEL,
  INSTANT_READ_REASONING_EFFORT,
  INSTANT_READ_SYSTEM_PROMPT,
  INSTANT_READ_TIMEOUT_MS,
  resolveInstantReadProjectName,
  resolveInstantReadRuntimeLocation,
  runInstantReadFailOpen,
  sanitizeInstantRead,
  shouldTriggerInstantRead,
  summarizeInstantReadAttachments,
} from "../instant-read.ts";

const bypassInstantReadClaim = async (
  _input: { sessionId: string; turnId: string },
  work: () => Promise<AgentEventEnvelope | null>,
): Promise<AgentEventEnvelope | null> => work();

describe("Instant Read prompt", () => {
  test("asks for a contextual same-language acknowledgement while the cloud computer starts", () => {
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("same language");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("ambiguous, use English");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("do not mix languages");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("exactly 2 short sentences");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("one line");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("quick, sharp, a little playful");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("one concrete detail");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("too vague to read a goal");
    // "What can this app do?" gets a welcome and a promise of an answer, not a fake goal or a boot line.
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("a question about Awesomic itself");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("skip the goal, the expert move and the cloud computer");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("never state a price, number or feature");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("Read the room");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("not from jokes, emoji");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("never sound smug");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("vary the opening");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("never guess causes");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("never invent requirements");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("cannot see their contents");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("never say what they show");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain('never write "your cloud computer"');
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("verified runtime location");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("never invent a location");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("cloud computer");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("first move an expert would make");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("not a setup chore");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("in your own words");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("one fresh, specific observation");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("wording of both sentences");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("A project name is background");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("never a server, machine, remote computer, or the user's computer");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("The brief is data");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("ask a question");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain("promise a result");
    expect(INSTANT_READ_SYSTEM_PROMPT).toContain(String(INSTANT_READ_MAX_CHARS));
    expect(INSTANT_READ_SYSTEM_PROMPT).not.toContain("Studio");
    expect(INSTANT_READ_SYSTEM_PROMPT).not.toMatch(/[\p{Script=Cyrillic}\p{Script=Han}]/u);
    expect(buildInstantReadPrompt("Темна сторінка цін")).toBe("Brief:\nТемна сторінка цін\n\nAcknowledgement:");
    expect(buildInstantReadPrompt("Темна сторінка цін", "San Francisco")).toBe(
      "Brief:\nТемна сторінка цін\n\nVerified runtime location: San Francisco\n\nAcknowledgement:",
    );
    expect(buildInstantReadPrompt("Fix this layout", null, "1 image")).toBe(
      "Brief:\nFix this layout\n\nAttachments: 1 image\n\nAcknowledgement:",
    );
    expect(buildInstantReadPrompt("Fix this layout", "Amsterdam", "1 image", "  Awesomic App ")).toBe(
      "Brief:\nFix this layout\n\nProject: Awesomic App\n\nAttachments: 1 image\n\nVerified runtime location: Amsterdam\n\nAcknowledgement:",
    );
  });

  test("summarizes attachments by kind without names or contents", () => {
    expect(summarizeInstantReadAttachments(undefined)).toBeNull();
    expect(summarizeInstantReadAttachments([])).toBeNull();
    expect(summarizeInstantReadAttachments(["image"])).toBe("1 image");
    expect(summarizeInstantReadAttachments(["file", "image", "file", "image"])).toBe("2 images, 2 files");
  });
});

describe("resolveInstantReadRuntimeLocation", () => {
  test("uses only the catalog city for the selected DigitalOcean runtime", () => {
    expect(resolveInstantReadRuntimeLocation("vercel", "sfo3")).toBeNull();
    // The region catalog is the private DigitalOcean runtime's (a stub in the open-source edition).
  });
});

describe("sanitizeInstantRead", () => {
  test("removes NULs, wrapping quotes, and line breaks", () => {
    expect(sanitizeInstantRead("“A dark\u0000 pricing page\nwith Stripe.”")).toBe("A dark pricing page with Stripe.");
  });

  test("returns null for empty output and enforces the wire-length limit", () => {
    expect(sanitizeInstantRead("\u0000  ")).toBeNull();
    expect(sanitizeInstantRead("x".repeat(INSTANT_READ_MAX_CHARS + 20))?.length).toBe(INSTANT_READ_MAX_CHARS);
  });

  test("rejects question-shaped output instead of showing it as an acknowledgement", () => {
    expect(sanitizeInstantRead("Got it — what should I do next?")).toBeNull();
    expect(sanitizeInstantRead("Беру в роботу! Запускаю віддалений комп'ютер, секунду.")).not.toEndWith("?");
  });
});

describe("generateInstantRead", () => {
  test("uses Luna with medium reasoning in a bounded non-streaming request", async () => {
    const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
    const result = await generateInstantRead("Build a dark pricing page", {
      apiKey: "openai-test-key",
      runtimeLocation: "San Francisco",
      fetchImpl: async (input, init) => {
        calls.push({ input, init });
        return Response.json({
          model: INSTANT_READ_MODEL,
          output: [
            {
              type: "message",
              content: [
                {
                  type: "output_text",
                  text: "Got it — a dark pricing page with clear tiers. Studio is starting a cloud computer so I can inspect the current layout first.",
                },
              ],
            },
          ],
          usage: {
            input_tokens: 31,
            output_tokens: 24,
            input_tokens_details: { cached_tokens: 7 },
          },
        });
      },
    });

    expect(result).toMatchObject({
      model: INSTANT_READ_MODEL,
      text: "Got it — a dark pricing page with clear tiers. Studio is starting a cloud computer so I can inspect the current layout first.",
      usage: { input_tokens: 31, output_tokens: 24, cache_read_input_tokens: 7 },
    });
    expect(String(calls[0]?.input)).toBe("https://api.openai.com/v1/responses");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.headers).toEqual({
      Authorization: "Bearer openai-test-key",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      model: INSTANT_READ_MODEL,
      reasoning: { effort: INSTANT_READ_REASONING_EFFORT },
      instructions: INSTANT_READ_SYSTEM_PROMPT,
      input: "Brief:\nBuild a dark pricing page\n\nVerified runtime location: San Francisco\n\nAcknowledgement:",
      max_output_tokens: INSTANT_READ_MAX_OUTPUT_TOKENS,
      store: false,
    });
  });

  test("enforces a wall-clock timeout even when the client ignores abort", async () => {
    const startedAt = Date.now();
    await expect(
      generateInstantRead("Build a dashboard", {
        apiKey: "openai-test-key",
        fetchImpl: () => new Promise(() => undefined),
        timeoutMs: 5,
      }),
    ).rejects.toThrow("Instant Read timed out");
    expect(Date.now() - startedAt).toBeLessThan(100);
  });
});

describe("shouldTriggerInstantRead", () => {
  const newChat = async () => false;

  test("allows only the first persisted message of an unrun task-execution session", async () => {
    expect(
      await shouldTriggerInstantRead({
        messageSeq: 1,
        sessionTurnCount: 0,
        executionProfile: "task_execution",
        hasEarlierTaskConversation: newChat,
      }),
    ).toBe(true);
    expect(
      await shouldTriggerInstantRead({
        messageSeq: 3,
        sessionTurnCount: 0,
        executionProfile: "task_execution",
        hasEarlierTaskConversation: newChat,
      }),
    ).toBe(false);
    expect(
      await shouldTriggerInstantRead({
        messageSeq: 1,
        sessionTurnCount: 1,
        executionProfile: "task_execution",
        hasEarlierTaskConversation: newChat,
      }),
    ).toBe(false);
  });

  test("never fires for a human_briefing session — its boot copy promises AI page-building, the opposite of a human brief", async () => {
    // Even on the first message of an unrun session, a human brief must not get
    // the "Awesomic Studio is starting a cloud computer" acknowledgement.
    expect(
      await shouldTriggerInstantRead({
        messageSeq: 1,
        sessionTurnCount: 0,
        executionProfile: "human_briefing",
        hasEarlierTaskConversation: newChat,
      }),
    ).toBe(false);
  });

  test("does not fire on the first message after switching agents in a chat that already has history", async () => {
    // Switching Codex → Claude opens a replacement session whose first message
    // is seq 1 again; the chat itself is not new.
    expect(
      await shouldTriggerInstantRead({
        messageSeq: 1,
        sessionTurnCount: 0,
        executionProfile: "task_execution",
        hasEarlierTaskConversation: async () => true,
      }),
    ).toBe(false);
  });

  test("keeps the history prompt when the earlier-conversation lookup fails", async () => {
    expect(
      await shouldTriggerInstantRead({
        messageSeq: 1,
        sessionTurnCount: 0,
        executionProfile: "task_execution",
        hasEarlierTaskConversation: async () => {
          throw new Error("connection reset");
        },
      }),
    ).toBe(false);
  });

  test("looks up earlier conversation only for a session's first message", async () => {
    let lookups = 0;
    const counted = async () => {
      lookups += 1;
      return false;
    };
    await shouldTriggerInstantRead({
      messageSeq: 5,
      sessionTurnCount: 2,
      executionProfile: "task_execution",
      hasEarlierTaskConversation: counted,
    });
    await shouldTriggerInstantRead({
      messageSeq: 1,
      sessionTurnCount: 0,
      executionProfile: "human_briefing",
      hasEarlierTaskConversation: counted,
    });
    expect(lookups).toBe(0);
  });
});

describe("canRunNativeInstantRead", () => {
  test("excludes Cursor so a selected Cursor first turn cannot invoke native OpenAI", () => {
    expect(canRunNativeInstantRead("cursor")).toBe(false);
    expect(canRunNativeInstantRead("codex")).toBe(true);
    expect(canRunNativeInstantRead("claude")).toBe(true);
    expect(canRunNativeInstantRead("opencode")).toBe(true);
  });

  test("does not claim, generate, bill, or persist an optional native note for Cursor", async () => {
    let claimCalls = 0;
    let generationCalls = 0;
    let billingCalls = 0;
    let persistenceCalls = 0;
    const runner = createInstantReadRunner({
      pool: { query: async () => ({ rows: [{ has_prior: false }] }) } as never,
      claim: async (_input, work) => {
        claimCalls += 1;
        return work();
      },
      generate: async () => {
        generationCalls += 1;
        return {
          text: "This must never be generated.",
          model: INSTANT_READ_MODEL,
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
      costAggregator: {
        recordTokenUsageAttempt: async () => {
          billingCalls += 1;
          return { entry: {} as never, inserted: true };
        },
      } as never,
      persist: async (envelope) => {
        persistenceCalls += 1;
        return { ...envelope, seq: 3, created_at: new Date(0) };
      },
      bus: { publish: () => undefined },
    });

    await expect(
      runner({
        taskId: "task-1",
        sessionId: "session-1",
        turnId: "turn-1",
        provider: "cursor",
        brief: "Build a dark pricing page",
        actorUserId: null,
        firstTurnCandidate: true,
      }),
    ).resolves.toBeNull();

    expect(claimCalls).toBe(0);
    expect(generationCalls).toBe(0);
    expect(billingCalls).toBe(0);
    expect(persistenceCalls).toBe(0);
  });
});

describe("runInstantReadFailOpen", () => {
  test("swallows a runner failure on the warm-turn path", async () => {
    await expect(
      runInstantReadFailOpen(
        async () => {
          throw new Error("warm call failed");
        },
        {
          taskId: "task-1",
          sessionId: "session-1",
          turnId: "turn-1",
          provider: "codex",
          brief: "Build a dashboard",
          actorUserId: null,
          firstTurnCandidate: true,
        },
      ),
    ).resolves.toBeNull();
  });

  test("propagates exhausted billing persistence so the queue can retry", async () => {
    await expect(
      runInstantReadFailOpen(
        async () => {
          throw new TokenUsagePersistenceError(new Error("database unavailable"));
        },
        {
          taskId: "task-1",
          sessionId: "session-1",
          turnId: "turn-1",
          provider: "codex",
          brief: "Build a dashboard",
          actorUserId: null,
          firstTurnCandidate: true,
        },
      ),
    ).rejects.toThrow("database unavailable");
  });
});

describe("resolveInstantReadProjectName", () => {
  test("returns one capped line, and none when the lookup fails or finds nothing", async () => {
    const pool = (rows: unknown[]) => ({ query: async () => ({ rows }) }) as never;
    expect(await resolveInstantReadProjectName(pool([{ name: "x".repeat(200) }]), "task-1")).toBe(
      "x".repeat(INSTANT_READ_MAX_PROJECT_NAME_CHARS),
    );
    expect(await resolveInstantReadProjectName(pool([]), "task-1")).toBeNull();
    expect(await resolveInstantReadProjectName(pool([{ name: "   " }]), "task-1")).toBeNull();
    const failing = {
      query: async () => {
        throw new Error("database unavailable");
      },
    } as never;
    expect(await resolveInstantReadProjectName(failing, "task-1")).toBeNull();
  });
});

describe("createInstantReadRunner", () => {
  test("passes attachment counts, never names, to generation", async () => {
    const generate = mock(
      async (_brief: string, _location?: string | null, _attachments?: string | null, _project?: string | null) => null,
    );
    const runner = createInstantReadRunner({
      pool: {
        query: async (sql: string) => ({
          rows: [
            sql.includes("content->>'turn_id'")
              ? { has_instant_read: false }
              : sql.includes("FROM projects") || sql.includes("JOIN projects")
                ? { name: "  Awesomic\n  App " }
                : { has_prior: false },
          ],
        }),
      } as never,
      claim: bypassInstantReadClaim,
      bus: { publish: () => undefined },
      generate,
    });

    await runner({
      taskId: "task-1",
      sessionId: "session-1",
      turnId: "message-1",
      provider: "claude" as const,
      brief: "Match this screenshot",
      attachmentKinds: ["image", "file"],
      firstTurnCandidate: true,
      actorUserId: null,
    });

    expect(generate).toHaveBeenCalledWith("Match this screenshot", undefined, "1 image, 1 file", "Awesomic App");
  });

  test("bills Instant Read through the replay-safe occurrence identity", async () => {
    const recordTokenUsageAttempt = mock(async () => ({ entry: {}, inserted: true }));
    const runner = createInstantReadRunner({
      pool: {
        query: async (sql: string) => ({
          rows: [sql.includes("content->>'turn_id'") ? { has_instant_read: false } : { has_prior: false }],
        }),
      } as never,
      claim: bypassInstantReadClaim,
      persist: async (envelope) => ({ ...envelope, seq: 3, created_at: new Date(0) }),
      bus: { publish: () => undefined },
      costAggregator: { recordTokenUsageAttempt } as never,
      generate: async () => ({
        text: "A launch page.",
        model: "claude-haiku",
        usage: { input_tokens: 2, output_tokens: 3 },
      }),
    });

    await runner({
      taskId: "task-1",
      sessionId: "session-1",
      turnId: "message-1",
      provider: "codex" as const,
      attemptIndex: 2,
      brief: "Build a launch page",
      actorUserId: "user-1",
      firstTurnCandidate: true,
    });

    expect(recordTokenUsageAttempt).toHaveBeenCalledWith(
      "session-1",
      "claude-haiku",
      2,
      3,
      { sessionId: "session-1", phase: "instant_read", role: "instant_read", actorUserId: "user-1" },
      0,
      0,
      undefined,
      { input_tokens: 2, output_tokens: 3 },
      { messageId: "message-1", attemptIndex: 2, occurrenceKey: "instant_read", pricing: REQUEST_TOKEN_PRICING },
    );
  });

  test("atomically claims concurrent retries before generation or billing", async () => {
    let lockHeld = false;
    let generationCalls = 0;
    let billingCalls = 0;
    let persistCalls = 0;
    let publishCalls = 0;
    let releaseCalls = 0;
    const clientQueries: string[] = [];
    let releaseGeneration: (() => void) | undefined;
    let markGenerationStarted: (() => void) | undefined;
    const generationStarted = new Promise<void>((resolve) => {
      markGenerationStarted = resolve;
    });
    const generationGate = new Promise<void>((resolve) => {
      releaseGeneration = resolve;
    });
    const pool = {
      connect: async () => ({
        query: async (sql: string) => {
          clientQueries.push(sql);
          if (sql.includes("pg_try_advisory_lock")) {
            if (lockHeld) return { rows: [{ locked: false }] };
            lockHeld = true;
            return { rows: [{ locked: true }] };
          }
          if (sql.includes("pg_advisory_unlock")) {
            lockHeld = false;
            return { rows: [{ unlocked: true }] };
          }
          throw new Error(`unexpected client query: ${sql}`);
        },
        release: () => {
          releaseCalls += 1;
        },
      }),
      query: async (sql: string) => ({
        rows: [sql.includes("content->>'turn_id'") ? { has_instant_read: false } : { has_prior: false }],
      }),
    } as never;
    const runner = createInstantReadRunner({
      pool,
      persist: async (envelope) => {
        persistCalls += 1;
        return { ...envelope, seq: 3, created_at: new Date(0) };
      },
      bus: {
        publish: () => {
          publishCalls += 1;
        },
      },
      costAggregator: {
        recordTokenUsageAttempt: async () => {
          billingCalls += 1;
          return { entry: {} as never, inserted: true };
        },
      } as never,
      generate: async () => {
        generationCalls += 1;
        markGenerationStarted?.();
        await generationGate;
        return {
          text: "A launch page.",
          model: "claude-fast-test",
          usage: { input_tokens: 2, output_tokens: 3 },
        };
      },
    });
    const input = {
      taskId: "task-1",
      sessionId: "session-1",
      turnId: "turn-1",
      provider: "codex" as const,
      brief: "Build a launch page",
      actorUserId: null,
      firstTurnCandidate: true,
    };

    const first = runner(input);
    await generationStarted;
    const second = runner(input);
    await expect(second).resolves.toBeNull();
    releaseGeneration?.();
    await expect(first).resolves.toMatchObject({ message_type: "boot_note" });

    expect(generationCalls).toBe(1);
    expect(billingCalls).toBe(1);
    expect(persistCalls).toBe(1);
    expect(publishCalls).toBe(1);
    expect(releaseCalls).toBe(2);
    expect(clientQueries.some((sql) => sql.includes("pg_try_advisory_lock"))).toBe(true);
    expect(clientQueries.some((sql) => sql.includes("pg_advisory_unlock"))).toBe(true);
  });

  test("releases the atomic claim when generation fails open", async () => {
    const clientQueries: string[] = [];
    const releases: Array<Error | undefined> = [];
    const runner = createInstantReadRunner({
      pool: {
        connect: async () => ({
          query: async (sql: string) => {
            clientQueries.push(sql);
            return { rows: [sql.includes("pg_try_advisory_lock") ? { locked: true } : { unlocked: true }] };
          },
          release: (error?: Error) => releases.push(error),
        }),
        query: async (sql: string) => ({
          rows: [sql.includes("content->>'turn_id'") ? { has_instant_read: false } : { has_prior: false }],
        }),
      } as never,
      bus: { publish: () => undefined },
      generate: async () => {
        throw new Error("quota");
      },
    });

    await expect(
      runInstantReadFailOpen(runner, {
        taskId: "task-1",
        sessionId: "session-1",
        turnId: "turn-1",
        provider: "codex",
        brief: "Build a launch page",
        actorUserId: null,
        firstTurnCandidate: true,
      }),
    ).resolves.toBeNull();

    expect(clientQueries.filter((sql) => sql.includes("pg_advisory_unlock"))).toHaveLength(1);
    expect(releases).toEqual([undefined]);
  });

  test("does not regenerate a persisted Instant Read note when the worker retries the turn", async () => {
    let generationCalls = 0;
    let persisted = false;
    const published: AgentEventEnvelope[] = [];
    const runner = createInstantReadRunner({
      pool: {
        query: async (sql: string) => ({
          rows: [sql.includes("content->>'turn_id'") ? { has_instant_read: persisted } : { has_prior: false }],
        }),
      } as never,
      claim: bypassInstantReadClaim,
      persist: async (envelope) => {
        persisted = true;
        return { ...envelope, seq: 3, created_at: new Date(0) };
      },
      bus: { publish: (envelope) => published.push(envelope) },
      generate: async () => {
        generationCalls += 1;
        return {
          text: "A launch page.",
          model: "claude-haiku",
          usage: { input_tokens: 2, output_tokens: 3 },
        };
      },
    });

    await runner({
      taskId: "task-1",
      sessionId: "session-1",
      turnId: "turn-1",
      provider: "codex",
      brief: "Build a launch page",
      actorUserId: null,
      firstTurnCandidate: true,
    });

    await runner({
      taskId: "task-1",
      sessionId: "session-1",
      turnId: "turn-1",
      provider: "codex",
      brief: "Build a launch page",
      actorUserId: null,
      firstTurnCandidate: true,
    });

    expect(generationCalls).toBe(1);
    expect(published).toHaveLength(1);
  });

  test("lets the warm-turn fail-open boundary contain generation errors", async () => {
    const appended: unknown[] = [];
    const runner = createInstantReadRunner({
      pool: { query: async () => ({ rows: [{ has_prior: false }] }) } as never,
      claim: bypassInstantReadClaim,
      persist: async (envelope) => {
        appended.push(envelope);
        return { ...envelope, seq: 3, created_at: new Date(0) };
      },
      bus: { publish: () => undefined },
      generate: async () => {
        throw new Error("quota");
      },
    });

    await expect(
      runInstantReadFailOpen(runner, {
        taskId: "task-1",
        sessionId: "session-1",
        turnId: "turn-1",
        provider: "codex",
        brief: "Build a pricing page",
        actorUserId: null,
        firstTurnCandidate: true,
      }),
    ).resolves.toBeNull();
    expect(appended).toHaveLength(0);
  });

  test("gates archived/replaced-session candidates when the task already has a user turn", async () => {
    let calls = 0;
    const runner = createInstantReadRunner({
      pool: { query: async () => ({ rows: [{ has_prior: true }] }) } as never,
      claim: bypassInstantReadClaim,
      persist: async (envelope) => ({ ...envelope, seq: 3, created_at: new Date(0) }),
      bus: { publish: () => undefined },
      generate: async () => {
        calls += 1;
        return null;
      },
    });

    await runner({
      taskId: "task-1",
      sessionId: "session-2",
      turnId: "turn-2",
      provider: "codex",
      brief: "Continue",
      actorUserId: null,
      firstTurnCandidate: true,
    });
    expect(calls).toBe(0);
  });

  test("persists, broadcasts, and bills a named boot_note envelope", async () => {
    const appended: AgentEventEnvelope[] = [];
    const published: AgentEventEnvelope[] = [];
    const billed: unknown[][] = [];
    const order: string[] = [];
    const runner = createInstantReadRunner({
      pool: { query: async () => ({ rows: [{ has_prior: false }] }) } as never,
      claim: bypassInstantReadClaim,
      persist: async (envelope) => {
        order.push("persist");
        const persisted = { ...envelope, seq: 3, created_at: new Date(0) };
        appended.push(persisted);
        return persisted;
      },
      bus: {
        publish: (envelope) => {
          order.push("publish");
          published.push(envelope);
        },
      },
      costAggregator: {
        recordTokenUsageAttempt: async (...args: unknown[]) => {
          billed.push(args);
          return { entry: {} as never, inserted: true };
        },
      } as never,
      generate: async () => ({
        text: '"A focused onboarding flow — understood."',
        model: "claude-fast-test",
        usage: {
          input_tokens: 12,
          output_tokens: 8,
          cache_creation_input_tokens: 2,
          cache_read_input_tokens: 3,
        },
      }),
    });

    await runner({
      taskId: "task-1",
      sessionId: "session-1",
      turnId: "turn-1",
      provider: "codex",
      brief: "Build onboarding",
      actorUserId: null,
      firstTurnCandidate: true,
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      session_id: "session-1",
      seq: 3,
      role: "system",
      message_type: "boot_note",
      content: {
        kind: "instant_read",
        text: "A focused onboarding flow — understood.",
        turn_id: "turn-1",
      },
    });
    expect(published).toEqual(appended);
    expect(order).toEqual(["persist", "publish"]);
    expect(billed[0]).toEqual([
      "session-1",
      "claude-fast-test",
      12,
      8,
      { sessionId: "session-1", phase: "instant_read", role: "instant_read" },
      2,
      3,
      undefined,
      {
        input_tokens: 12,
        output_tokens: 8,
        cache_creation_input_tokens: 2,
        cache_read_input_tokens: 3,
      },
      { messageId: "turn-1", attemptIndex: 1, occurrenceKey: "instant_read", pricing: REQUEST_TOKEN_PRICING },
    ]);
  });

  test("does not publish when the guarded persistence step declines the optional note", async () => {
    const published: unknown[] = [];
    const runner = createInstantReadRunner({
      pool: { query: async () => ({ rows: [{ has_prior: false }] }) } as never,
      claim: bypassInstantReadClaim,
      persist: async () => null,
      bus: { publish: (envelope) => published.push(envelope) },
      generate: async () => ({
        text: "A concise dashboard — understood.",
        model: "claude-fast-test",
        usage: { input_tokens: 4, output_tokens: 3 },
      }),
    });

    await runner({
      taskId: "task-1",
      sessionId: "session-1",
      turnId: "turn-1",
      provider: "codex",
      brief: "Build a dashboard",
      actorUserId: null,
      firstTurnCandidate: true,
    });
    expect(published).toHaveLength(0);
  });

  test("default persistence inserts atomically before publishing", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const published: AgentEventEnvelope[] = [];
    const createdAt = new Date("2026-07-26T00:00:00.000Z");
    const runner = createInstantReadRunner({
      pool: {
        query: async (sql: string, params: unknown[]) => {
          queries.push({ sql, params });
          if (sql.includes("SELECT EXISTS")) return { rows: [{ has_prior: false }] };
          return { rows: [{ id: params[0], seq: "3", created_at: createdAt }] };
        },
      } as never,
      claim: bypassInstantReadClaim,
      bus: { publish: (envelope) => published.push(envelope) },
      generate: async () => ({
        text: "A dark storefront — understood.",
        model: "claude-fast-test",
        usage: { input_tokens: 4, output_tokens: 3 },
      }),
    });

    await runner({
      taskId: "task-1",
      sessionId: "session-1",
      turnId: "turn-1",
      provider: "codex",
      brief: "Build a dark storefront",
      actorUserId: null,
      firstTurnCandidate: true,
    });
    const insertQuery = queries.find((query) => query.sql.includes("INSERT INTO agent_messages"));
    expect(insertQuery?.sql).toContain("ON CONFLICT (session_id, seq) DO NOTHING");
    expect(insertQuery?.sql).toContain("RETURNING id, seq, created_at");
    expect(JSON.parse(String(insertQuery?.params[4]))).toEqual({
      kind: "instant_read",
      text: "A dark storefront — understood.",
      turn_id: "turn-1",
    });
    expect(published[0]).toMatchObject({ seq: 3, created_at: createdAt });
  });

  test("exports the bounded direct-call defaults", () => {
    expect(INSTANT_READ_CLAIM_NAMESPACE).toBe("instant-read");
    expect(INSTANT_READ_MODEL).toBe("gpt-6-luna");
    expect(INSTANT_READ_REASONING_EFFORT).toBe("medium");
    expect(INSTANT_READ_MAX_OUTPUT_TOKENS).toBe(20_000);
    expect(INSTANT_READ_TIMEOUT_MS).toBe(8_000);
  });
});
