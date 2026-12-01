import { describe, expect, test } from "bun:test";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import { createMcpUsageExtractor } from "@/monitoring/mcp-usage-extractor.ts";
import { PrivateFsOperationIndeterminateError } from "@/sandbox/backend.ts";
import type { NormalizedEvent } from "../../providers/normalized-event.ts";
import { isStaleSessionError } from "../../stale-session-context.ts";
import { ProviderSubscriptionTurnError } from "../errors.ts";
import {
  CUSTOM_PROXY_REQUEST_TOO_LARGE_HINT,
  PROVIDER_REQUEST_TOO_LARGE_HINT,
  personalProviderCliExitError,
  personalProviderFailureShape,
  providerSubscriptionStreamError,
  redactCustomProxyError,
  sanitizePersonalProviderError,
  sanitizePersonalProviderEvent,
} from "../failure-classifier.ts";

const auth = {
  source: "user_subscription" as const,
  provider: "codex" as const,
  providerEnv: { CODEX_HOME: "/private" },
  redactionValues: ["synthetic-secret-marker"],
};

describe("personal provider failure sanitization", () => {
  const encodedSecretForms = (secret: string): string[] => [
    secret,
    Buffer.from(secret, "utf8").toString("base64"),
    Buffer.from(secret, "utf8").toString("base64url"),
    encodeURIComponent(secret),
    JSON.stringify(secret).slice(1, -1),
  ];

  test("keeps provider error text unchanged except for known credential values", async () => {
    const marker = "synthetic-secret-marker";
    const authError = sanitizePersonalProviderError(new Error(`401 invalid_grant ${marker}`), "codex");
    const limit = await sanitizePersonalProviderEvent(
      { type: "session.error", message: `429 quota exhausted ${marker}`, recoverable: true },
      auth,
    );
    expect(authError).toMatchObject({ code: "auth_expired" });
    expect(authError.message).not.toContain(marker);
    expect(limit).toMatchObject({
      type: "session.error",
      message: "429 quota exhausted [redacted]",
      providerAuthErrorCode: ProviderSubscriptionErrorCode.ProviderLimit,
    });
    expect(JSON.stringify(limit)).not.toContain(marker);
  });

  test("suppresses unknown raw diagnostics on personal turns", async () => {
    const marker = "synthetic-secret-marker";
    expect(sanitizePersonalProviderError(new Error(`crash ${marker}`), "codex").message).toBe(
      "Personal provider turn failed.",
    );
    expect(
      await sanitizePersonalProviderEvent({ type: "provider.notice", provider: "codex", message: marker }, auth),
    ).toMatchObject({ message: "Personal provider notice." });
  });

  test("keeps a stale provider session resumable without retaining personal provider details", () => {
    const marker = "synthetic-secret-marker";
    const claude = sanitizePersonalProviderError(
      new Error(`Claude Code returned an error result: No conversation found with session ID: ${marker}`),
      "claude",
    );
    const codex = sanitizePersonalProviderError(new Error(`thread ${marker} not found`), "codex");

    for (const [sanitized, provider] of [
      [claude, "claude"],
      [codex, "codex"],
    ] as const) {
      expect(isStaleSessionError(sanitized, provider)).toBe(true);
      expect(sanitized.message).not.toContain(marker);
    }
    // A dead login still wins over resume prose: replaying it would meet the same credential.
    expect(
      sanitizePersonalProviderError(new Error(`401 Unauthorized: cannot resume session ${marker}`), "codex"),
    ).toMatchObject({ code: "auth_expired" });
    // Codex resume prose is not a stale Claude session.
    expect(sanitizePersonalProviderError(new Error(`thread ${marker} not found`), "claude").message).toBe(
      "Personal provider turn failed.",
    );
  });

  test("preserves the typed no-pull fence without retaining personal provider details", () => {
    const marker = "synthetic-secret-marker";
    const sanitized = sanitizePersonalProviderError(
      new PrivateFsOperationIndeterminateError(`termination uncertain ${marker}`, { cause: new Error(marker) }),
      "codex",
    );

    expect(sanitized).toBeInstanceOf(PrivateFsOperationIndeterminateError);
    expect(sanitized.message).toBe("Provider operation outcome is indeterminate");
    expect(sanitized.message).not.toContain(marker);
    expect(sanitized.cause).toBeUndefined();
  });

  test("redacts loaded credentials from every provider-authored transcript shape and suppresses deltas", async () => {
    const marker = "synthetic-secret-marker";
    const events: NormalizedEvent[] = [
      { type: "message", role: "assistant", text: `token=${marker}` },
      { type: "thinking", text: marker },
      { type: "tool_use", toolName: "shell", toolUseId: "tool-1", input: { command: `echo ${marker}` } },
      { type: "tool_result", toolUseId: "tool-1", output: { nested: [marker] }, isError: false },
      { type: "tool_summary", summary: marker, precedingToolUseIds: ["tool-1"] },
      { type: "subagent.errored", agentName: "child", subagentId: "child-1", message: marker },
    ];
    for (const event of events) {
      expect(JSON.stringify(await sanitizePersonalProviderEvent(event, auth))).not.toContain(marker);
    }
    expect(
      await sanitizePersonalProviderEvent({ type: "message.delta", messageId: "message-1", textDelta: marker }, auth),
    ).toEqual({ type: "progress" });
  });

  test("retains only the named auth/limit signal from raw CLI diagnostics", () => {
    expect(personalProviderCliExitError("401 invalid_grant synthetic-secret-marker", "codex")).toMatchObject({
      code: "auth_expired",
    });
    expect(personalProviderCliExitError("429 quota synthetic-secret-marker", "codex")).toMatchObject({
      code: "provider_limit",
    });
    expect(personalProviderCliExitError("unexpected synthetic-secret-marker", "codex").message).toBe(
      "Personal provider turn failed.",
    );
  });

  test("classifies nested provider error strings without rewriting them", async () => {
    const quota = await sanitizePersonalProviderEvent(
      { type: "session.error", message: '{"error":{"status":429,"message":"quota exhausted"}}', recoverable: true },
      auth,
    );
    const expired = await sanitizePersonalProviderEvent(
      {
        type: "session.error",
        message: '{"error":{"status":401,"message":"access token expired"}}',
        recoverable: false,
      },
      auth,
    );
    expect(quota).toMatchObject({
      message: '{"error":{"status":429,"message":"quota exhausted"}}',
    });
    expect(expired).toMatchObject({ message: '{"error":{"status":401,"message":"access token expired"}}' });
  });

  test("loads a Codex refresh generation before emitting a durable assistant message", async () => {
    const redactionValues = ["initial-secret-marker"];
    const refreshedSecret = "refreshed-secret-marker";
    const sanitized = await sanitizePersonalProviderEvent(
      { type: "message", role: "assistant", text: refreshedSecret },
      {
        ...auth,
        redactionValues,
        refreshRedactionValues: async () => {
          redactionValues.push(refreshedSecret);
        },
      },
    );
    expect(sanitized).toEqual({ type: "message", role: "assistant", text: "[redacted]" });
  });

  test("refreshes rotated Codex credentials before exposing a provider error string", async () => {
    const redactionValues = ["initial-secret-marker"];
    const rotatedSecret = "rotated-provider-secret";
    let refreshReads = 0;
    const sanitized = await sanitizePersonalProviderEvent(
      {
        type: "session.error",
        message: `  provider rejected ${rotatedSecret}\n  `,
        recoverable: false,
        providerOrigin: true,
      },
      {
        ...auth,
        redactionValues,
        refreshRedactionValues: async () => {
          refreshReads += 1;
          redactionValues.push(rotatedSecret);
        },
      },
    );

    expect(refreshReads).toBe(1);
    expect(sanitized).toMatchObject({
      type: "session.error",
      message: "  provider rejected [redacted]\n  ",
      providerOrigin: true,
    });
  });

  test("redacts every recoverable encoding of Claude and current, previous, and refreshed Codex secrets", async () => {
    const claudeSecret = 'claude/setup+token"with-encoding';
    const claudeForms = encodedSecretForms(claudeSecret);
    const claudeSanitized = await sanitizePersonalProviderEvent(
      {
        type: "tool_result",
        toolUseId: "claude-encoded-secret",
        output: { nested: claudeForms },
        isError: false,
      },
      {
        source: "user_subscription",
        provider: "claude",
        providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: claudeSecret },
        redactionValues: [claudeSecret],
      },
    );
    const claudeOutput = JSON.stringify(claudeSanitized);
    for (const form of new Set(claudeForms)) expect(claudeOutput).not.toContain(form);

    const previousSecret = 'codex/previous+token"encoded';
    const currentSecret = 'codex/current+token"encoded';
    const refreshedSecret = 'codex/refreshed+token"encoded';
    const redactionValues = [previousSecret, currentSecret];
    const codexForms = [previousSecret, currentSecret, refreshedSecret].flatMap(encodedSecretForms);
    const codexSanitized = await sanitizePersonalProviderEvent(
      { type: "message", role: "assistant", text: codexForms.join(" ") },
      {
        ...auth,
        redactionValues,
        refreshRedactionValues: async () => {
          redactionValues.push(refreshedSecret);
        },
      },
    );
    const codexOutput = JSON.stringify(codexSanitized);
    for (const form of new Set(codexForms)) expect(codexOutput).not.toContain(form);
  });

  test("tool-heavy personal streams keep useful metadata without refresh reads or arbitrary payloads", async () => {
    let refreshReads = 0;
    const personalAuth = {
      ...auth,
      refreshRedactionValues: async () => {
        refreshReads += 1;
      },
    };

    for (let index = 0; index < 100; index += 1) {
      expect(
        await sanitizePersonalProviderEvent(
          {
            type: "tool_use",
            toolName: "shell",
            toolUseId: `tool-${index}`,
            input: { command: `echo rotated-secret-${index}` },
          },
          personalAuth,
        ),
      ).toEqual({
        type: "tool_use",
        toolName: "shell",
        toolUseId: `tool-${index}`,
        input: { redacted: true },
      });
      expect(
        await sanitizePersonalProviderEvent(
          {
            type: "tool_result",
            toolUseId: `tool-${index}`,
            output: { token: `rotated-secret-${index}` },
            isError: false,
          },
          personalAuth,
        ),
      ).toEqual({
        type: "tool_result",
        toolUseId: `tool-${index}`,
        output: { redacted: true },
        isError: false,
      });
    }

    expect(refreshReads).toBe(0);
    await sanitizePersonalProviderEvent({ type: "message", role: "assistant", text: "safe" }, personalAuth);
    expect(refreshReads).toBe(1);
  });

  test("Claude retains tool transcript content while recursively redacting its static setup token", async () => {
    const setupToken = "sk-ant-oat01-synthetic-static-setup-token";
    const claudeAuth = {
      source: "user_subscription" as const,
      provider: "claude" as const,
      providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: setupToken },
      redactionValues: [setupToken],
    };

    expect(
      await sanitizePersonalProviderEvent(
        {
          type: "tool_use",
          toolName: "shell",
          toolUseId: "claude-tool-1",
          input: { command: `printf public && printf ${setupToken}`, label: "visible metadata" },
        },
        claudeAuth,
      ),
    ).toEqual({
      type: "tool_use",
      toolName: "shell",
      toolUseId: "claude-tool-1",
      input: { command: "printf public && printf [redacted]", label: "visible metadata" },
    });
    expect(
      await sanitizePersonalProviderEvent(
        {
          type: "tool_result",
          toolUseId: "claude-tool-1",
          output: { stdout: `public ${setupToken}`, status: "complete" },
          isError: false,
        },
        claudeAuth,
      ),
    ).toEqual({
      type: "tool_result",
      toolUseId: "claude-tool-1",
      output: { stdout: "public [redacted]", status: "complete" },
      isError: false,
    });
    expect(
      await sanitizePersonalProviderEvent(
        { type: "provider.notice", provider: "claude", message: `diagnostic ${setupToken}` },
        claudeAuth,
      ),
    ).toEqual({ type: "provider.notice", provider: "claude", message: "Personal provider notice." });
    expect(
      await sanitizePersonalProviderEvent(
        { type: "message.delta", messageId: "claude-message-1", textDelta: setupToken },
        claudeAuth,
      ),
    ).toEqual({ type: "progress" });
  });

  test("Codex preserves only validated Studio Plan contracts after an immediate refresh and redaction", async () => {
    const redactionValues = ["initial-plan-secret-long-enough"];
    const rotatedSecret = "rotated-plan-secret-long-enough";
    let refreshReads = 0;
    const planAuth = {
      ...auth,
      redactionValues,
      refreshRedactionValues: async () => {
        refreshReads += 1;
        if (!redactionValues.includes(rotatedSecret)) redactionValues.push(rotatedSecret);
      },
    };

    expect(
      await sanitizePersonalProviderEvent(
        {
          type: "tool_use",
          toolName: "mcp__studio_plan__plan_create",
          toolUseId: "plan-tool-1",
          input: {
            subject: `Build ${rotatedSecret}`,
            active_form: "Building safely",
            untrusted_extra: rotatedSecret,
          },
        },
        planAuth,
      ),
    ).toEqual({
      type: "tool_use",
      toolName: "mcp__studio_plan__plan_create",
      toolUseId: "plan-tool-1",
      input: { subject: "Build [redacted]", active_form: "Building safely" },
    });
    expect(refreshReads).toBe(1);

    expect(
      await sanitizePersonalProviderEvent(
        {
          type: "tool_result",
          toolUseId: "plan-tool-1",
          output: {
            task_id: "1",
            status: "pending",
            subject: `Build ${rotatedSecret}`,
            active_form: "Building safely",
            untrusted_extra: rotatedSecret,
          },
          isError: false,
        },
        planAuth,
      ),
    ).toEqual({
      type: "tool_result",
      toolUseId: "plan-tool-1",
      output: {
        task_id: "1",
        status: "pending",
        subject: "Build [redacted]",
        active_form: "Building safely",
      },
      isError: false,
    });
    expect(refreshReads).toBe(2);

    expect(
      await sanitizePersonalProviderEvent(
        {
          type: "tool_use",
          toolName: "mcp__studio_plan__plan_update",
          toolUseId: "plan-tool-envelope",
          input: { task_id: "1", status: "completed" },
        },
        planAuth,
      ),
    ).toMatchObject({
      input: { task_id: "1", status: "completed" },
    });
    expect(
      await sanitizePersonalProviderEvent(
        {
          type: "tool_result",
          toolUseId: "plan-tool-envelope",
          output: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  task_id: "1",
                  status: "completed",
                  subject: `Build ${rotatedSecret}`,
                  active_form: "Building safely",
                  untrusted_extra: rotatedSecret,
                }),
              },
            ],
            structured_content: null,
          },
          isError: false,
        },
        planAuth,
      ),
    ).toEqual({
      type: "tool_result",
      toolUseId: "plan-tool-envelope",
      output: {
        task_id: "1",
        status: "completed",
        subject: "Build [redacted]",
        active_form: "Building safely",
      },
      isError: false,
    });

    expect(
      await sanitizePersonalProviderEvent(
        {
          type: "tool_use",
          toolName: "mcp__studio_plan__plan_create",
          toolUseId: "invalid-plan-tool",
          input: { subject: 17 },
        },
        planAuth,
      ),
    ).toMatchObject({ input: { redacted: true } });
  });

  test("Codex preserves only Studio-funded image and video cost fields after refresh", async () => {
    const rotatedSecret = "rotated-media-secret-long-enough";
    const redactionValues = ["initial-media-secret-long-enough"];
    let refreshReads = 0;
    const mediaAuth = {
      ...auth,
      redactionValues,
      refreshRedactionValues: async () => {
        refreshReads += 1;
        redactionValues.push(rotatedSecret);
      },
    };
    const extractor = createMcpUsageExtractor();

    for (const [toolUseId, toolName, model, costUsd, type] of [
      ["image-use", "mcp__imagegen__generate_image", "image-model", 0.039, "image_gen"],
      ["video-use", "mcp__imagegen__generate_video", "video-model", 0.8, "video_gen"],
    ] as const) {
      const use = await sanitizePersonalProviderEvent(
        {
          type: "tool_use",
          toolName,
          toolUseId,
          input: { prompt: rotatedSecret },
        },
        mediaAuth,
      );
      expect(use).toMatchObject({ input: { redacted: true } });
      expect(extractor.observe({ content: use } as never)).toEqual([]);

      const result = await sanitizePersonalProviderEvent(
        {
          type: "tool_result",
          toolUseId,
          output: {
            model,
            cost_usd: costUsd,
            url: `https://example.invalid/${rotatedSecret}`,
            diagnostic: rotatedSecret,
          },
          isError: false,
        },
        mediaAuth,
      );
      expect(JSON.stringify(result)).not.toContain(rotatedSecret);
      expect(result).toMatchObject({ output: { model, cost_usd: costUsd } });
      expect(result).not.toHaveProperty("output.url");
      const usage = extractor.observe({ content: result } as never);
      expect(usage).toEqual(
        type === "video_gen"
          ? [
              {
                model,
                costUsd,
                type,
                toolUseId,
                toolName,
                costSource: "provider",
                jobIdPresent: false,
                submitCount: 1,
                pollCount: 0,
              },
            ]
          : [{ model, costUsd, type }],
      );
    }

    const fallbackExtractor = createMcpUsageExtractor({ imageFallbackUsd: 0.05 });
    const fallbackUse = await sanitizePersonalProviderEvent(
      {
        type: "tool_use",
        toolName: "mcp__imagegen__generate_image",
        toolUseId: "fallback-image-use",
        input: { prompt: rotatedSecret },
      },
      mediaAuth,
    );
    fallbackExtractor.observe({ content: fallbackUse } as never);
    const fallbackResult = await sanitizePersonalProviderEvent(
      {
        type: "tool_result",
        toolUseId: "fallback-image-use",
        output: { model: "fallback-image-model", image_url: rotatedSecret },
        isError: false,
      },
      mediaAuth,
    );
    expect(fallbackExtractor.observe({ content: fallbackResult } as never)).toEqual([
      { model: "fallback-image-model", costUsd: 0.05, type: "image_gen", fallback: true },
    ]);
    expect(JSON.stringify(fallbackResult)).not.toContain(rotatedSecret);

    const mixedExtractor = createMcpUsageExtractor({ imageFallbackUsd: 0.05 });
    const mixedUse = await sanitizePersonalProviderEvent(
      {
        type: "tool_use",
        toolName: "mcp__imagegen__generate_image",
        toolUseId: "mixed-image-use",
        input: { prompt: rotatedSecret },
      },
      mediaAuth,
    );
    mixedExtractor.observe({ content: mixedUse } as never);
    const mixedResult = await sanitizePersonalProviderEvent(
      {
        type: "tool_result",
        toolUseId: "mixed-image-use",
        output: {
          model: "mixed-image-model",
          variants: [{ cost_usd: 0.04 }, { image_url: rotatedSecret }],
          total_cost_usd: 0.09,
        },
        isError: false,
      },
      mediaAuth,
    );
    expect(mixedResult).toMatchObject({
      output: {
        model: "mixed-image-model",
        variants: [{ cost_usd: 0.04 }, {}],
        total_cost_usd: 0.09,
      },
    });
    expect(JSON.stringify(mixedResult)).not.toContain(rotatedSecret);
    expect(mixedExtractor.observe({ content: mixedResult } as never)).toEqual([
      { model: "mixed-image-model", costUsd: 0.04, type: "image_gen" },
      { model: "mixed-image-model", costUsd: 0.05, type: "image_gen", fallback: true },
    ]);

    const invalidExtractor = createMcpUsageExtractor({ imageFallbackUsd: 0.05 });
    const invalidUse = await sanitizePersonalProviderEvent(
      {
        type: "tool_use",
        toolName: "mcp__imagegen__generate_image",
        toolUseId: "invalid-variant-use",
        input: { prompt: rotatedSecret },
      },
      mediaAuth,
    );
    invalidExtractor.observe({ content: invalidUse } as never);
    const invalidResult = await sanitizePersonalProviderEvent(
      {
        type: "tool_result",
        toolUseId: "invalid-variant-use",
        output: {
          model: "invalid-variant-model",
          variants: [null, "invalid", 17, ["not", "an", "output"]],
        },
        isError: false,
      },
      mediaAuth,
    );
    expect(invalidResult).toMatchObject({ output: { model: "invalid-variant-model", variants: [] } });
    expect(invalidExtractor.observe({ content: invalidResult } as never)).toEqual([]);
    expect(refreshReads).toBe(5);
  });
});

/**
 * A personal-auth turn deliberately never logs its CLI stderr — that text can
 * carry the user's OWN credentials, and the sandbox redactor only knows the
 * shapes that ride a sandbox turn (`Bearer`, `sbx_`, `rt_`, `sk-`). The cost
 * was total blindness: production showed `Personal provider turn failed.` with
 * no cause code and nothing logged (4 events / 2 dead sessions, 2026-08-06).
 *
 * The shape reporter closes that gap without ever carrying provider text.
 */
describe("personalProviderFailureShape", () => {
  test("reports the classification and size, never the content", () => {
    const secretish = 'refresh_token="oat01-DO-NOT-LOG" and Bearer abc.def';
    const shape = personalProviderFailureShape(secretish);

    expect(shape).toEqual({ classified: null, diagnostics_chars: secretish.length });
    // The whole point: no field may carry provider text.
    expect(JSON.stringify(shape)).not.toContain("oat01");
    expect(JSON.stringify(shape)).not.toContain("Bearer");
    expect(JSON.stringify(shape)).not.toContain("refresh_token");
  });

  test("distinguishes a silent exit from a noisy crash", () => {
    // The operator question this exists to answer.
    expect(personalProviderFailureShape("").diagnostics_chars).toBe(0);
    expect(personalProviderFailureShape("x".repeat(4096)).diagnostics_chars).toBe(4096);
  });

  test("carries the recognised code through when the failure IS classifiable", () => {
    expect(personalProviderFailureShape("HTTP 429 rate limit reached").classified).toBe(
      ProviderSubscriptionErrorCode.ProviderLimit,
    );
    expect(personalProviderFailureShape("401 unauthorized").classified).toBe(ProviderSubscriptionErrorCode.AuthExpired);
  });
});

describe("custom proxy redaction", () => {
  const token = "proxy-bearer-token-value";
  const proxyAuth = {
    source: "custom_proxy" as const,
    provider: "claude" as const,
    baseUrl: "https://proxy.example.com",
    token,
    redactionValues: [token],
  };

  test("scrubs the bare token from every event shape without replacing copy or classifying", async () => {
    const events: NormalizedEvent[] = [
      { type: "message", role: "assistant", text: `Authorization: Bearer ${token}` },
      { type: "tool_result", toolUseId: "tool-1", output: { nested: [token] }, isError: false },
      { type: "session.error", message: `401 unauthorized from proxy ${token}`, recoverable: false },
      { type: "thinking", text: `thinking about ${token}` },
    ];
    for (const event of events) {
      const sanitized = await sanitizePersonalProviderEvent(event, proxyAuth);
      const serialized = JSON.stringify(sanitized);
      expect(serialized).not.toContain(token);
      expect(serialized).toContain("[redacted]");
      expect(sanitized.type).toBe(event.type);
    }
    const sessionError = await sanitizePersonalProviderEvent(events[2] as NormalizedEvent, proxyAuth);
    expect(sessionError).toEqual({
      type: "session.error",
      message: "401 unauthorized from proxy [redacted]",
      recoverable: false,
    });
    expect(
      await sanitizePersonalProviderEvent({ type: "message.delta", messageId: "m", textDelta: "hi" }, proxyAuth),
    ).toEqual({
      type: "message.delta",
      messageId: "m",
      textDelta: "hi",
    });
  });

  test("tells the reader what to do when the chat's custom proxy refuses a request as too large", async () => {
    // A team chat shows this to every member; only the turn author owns the
    // proxy connection, so the copy must read true for a teammate as well.
    expect(CUSTOM_PROXY_REQUEST_TOO_LARGE_HINT).toBe(
      "The custom proxy this message was sent through (or the service behind it) refused the request as too large. Whoever manages that proxy can also raise its request size limit.",
    );
    // The queue adds what a new message does, on every route, after this proxy line.
    expect(PROVIDER_REQUEST_TOO_LARGE_HINT).toBe(
      "This usually means the chat's history, with its screenshots and images, grew past the request size limit. A new message continues this chat from a recap of the conversation so far.",
    );
    for (const hint of [CUSTOM_PROXY_REQUEST_TOO_LARGE_HINT, PROVIDER_REQUEST_TOO_LARGE_HINT]) {
      // The queue drops the oversized provider conversation, so a new chat is no longer the way out.
      expect(hint).not.toMatch(/new chat/i);
      expect(hint).not.toMatch(/\byour\b/i);
    }
    // Codex CLI's wording for a proxy's 413 (production, 2026-10-15/16).
    const codex413 = `unexpected status 413 Payload Too Large: body for ${token}, url: https://proxy.example.com/v1/responses`;
    const sanitized = await sanitizePersonalProviderEvent(
      { type: "session.error", message: codex413, recoverable: false },
      { ...proxyAuth, provider: "codex" },
    );
    expect(sanitized).toEqual({
      type: "session.error",
      message: `unexpected status 413 Payload Too Large: body for [redacted], url: https://proxy.example.com/v1/responses\n\n${CUSTOM_PROXY_REQUEST_TOO_LARGE_HINT}`,
      recoverable: false,
    });
    for (const reason of [
      "413 Request Entity Too Large",
      "HTTP 413 Content Too Large",
      // Claude CLI 2.1.293's copy for a proxy's 413 on a two-word prompt (local
      // stub proxy, 2026-10-16): wrong size, and advice a failed chat cannot follow.
      "Request too large (max 32MB). Accumulated images and attachments in the conversation pushed the request over the limit. Remove older images or compact the conversation.",
    ]) {
      const sanitized = await sanitizePersonalProviderEvent(
        { type: "session.error", message: reason, recoverable: false },
        proxyAuth,
      );
      expect(sanitized.type === "session.error" && sanitized.message).toBe(
        `${reason}\n\n${CUSTOM_PROXY_REQUEST_TOO_LARGE_HINT}`,
      );
    }
  });

  test("adds no size hint to other proxy errors or to non-proxy turns", async () => {
    for (const message of [
      "unexpected status 502 Bad Gateway",
      "wrote 413 files",
      "401 unauthorized",
      "a request too large (max 32MB) note mid-sentence",
      "content too large to display",
    ]) {
      const sanitized = await sanitizePersonalProviderEvent(
        { type: "session.error", message, recoverable: false },
        proxyAuth,
      );
      expect(sanitized.type === "session.error" && sanitized.message).toBe(message);
    }
    for (const message of ["unexpected status 413 Payload Too Large", "Request too large (max 32MB). Compact."]) {
      const studioRoute = await sanitizePersonalProviderEvent(
        { type: "session.error", message, recoverable: false },
        undefined,
      );
      expect(studioRoute.type === "session.error" && studioRoute.message).toBe(message);
    }
  });

  test("keeps the error class and scrubs only the token from a proxy error", () => {
    const raw = new Error(`fetch failed for ${token} (${Buffer.from(token).toString("base64")})`);
    const redacted = redactCustomProxyError(raw, proxyAuth);
    expect(redacted).toBe(raw);
    expect(redacted.message).toBe("fetch failed for [redacted] ([redacted])");
    expect(redacted.stack ?? "").not.toContain(token);
    const typed = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.SelectionStale);
    expect(redactCustomProxyError(typed, proxyAuth)).toBe(typed);
    const untouched = new Error(`kept ${token}`);
    expect(redactCustomProxyError(untouched, auth).message).toBe(`kept ${token}`);
    expect(redactCustomProxyError(untouched, undefined).message).toBe(`kept ${token}`);
  });
});

describe("personal provider stream error", () => {
  test("the first classified failure of the turn wins", () => {
    const limit = providerSubscriptionStreamError(null, { message: "rate_limit" });
    expect(limit).toBeInstanceOf(ProviderSubscriptionTurnError);
    expect(limit).toMatchObject({ code: ProviderSubscriptionErrorCode.ProviderLimit });
    expect(providerSubscriptionStreamError(limit, { message: "401 unauthorized" })).toBe(limit);
    const generic = new Error("boom");
    expect(providerSubscriptionStreamError(generic, { message: "rate_limit" })).toBe(generic);
  });

  test("an unclassified failure establishes nothing", () => {
    expect(providerSubscriptionStreamError(null, { message: "Selected model is at capacity" })).toBeNull();
  });
});
