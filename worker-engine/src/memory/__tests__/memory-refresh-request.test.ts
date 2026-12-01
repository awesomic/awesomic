import { describe, expect, test } from "bun:test";
import {
  buildMemoryRefreshRequest,
  decodeMemoryRefreshCursor,
  encodeMemoryRefreshCursor,
  estimateMemoryRefreshProviderTokens,
  MEMORY_REFRESH_ADMISSION_LIMIT_BYTES,
  MEMORY_REFRESH_ADMISSION_LIMIT_TOKENS,
  MEMORY_REFRESH_MODEL,
  MEMORY_REFRESH_OUTPUT_RESERVE_BYTES,
  MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS,
  MEMORY_REFRESH_PROVIDER,
  MEMORY_REFRESH_STRUCTURED_OUTPUT_OVERHEAD_TOKENS,
  measureMemoryRefreshAdmission,
  parseMemoryRefreshOutput,
} from "../memory-refresh-request.ts";

const ROUTE = { provider: MEMORY_REFRESH_PROVIDER, model: MEMORY_REFRESH_MODEL };

describe("daily Memory refresh request", () => {
  test("measures the exact token and byte boundaries plus one byte", () => {
    const tokenBoundaryBytes =
      (MEMORY_REFRESH_ADMISSION_LIMIT_TOKENS -
        MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS -
        MEMORY_REFRESH_STRUCTURED_OUTPUT_OVERHEAD_TOKENS) *
      2;
    const tokenBoundary = measureMemoryRefreshAdmission("x".repeat(tokenBoundaryBytes), ROUTE);
    const tokenOverflow = measureMemoryRefreshAdmission("x".repeat(tokenBoundaryBytes + 1), ROUTE);
    expect(tokenBoundary.admissionTokens).toBe(MEMORY_REFRESH_ADMISSION_LIMIT_TOKENS);
    expect(tokenOverflow.admissionTokens).toBe(MEMORY_REFRESH_ADMISSION_LIMIT_TOKENS + 1);

    const byteBoundaryLength = MEMORY_REFRESH_ADMISSION_LIMIT_BYTES - MEMORY_REFRESH_OUTPUT_RESERVE_BYTES;
    const byteBoundary = measureMemoryRefreshAdmission("x".repeat(byteBoundaryLength), ROUTE);
    const byteOverflow = measureMemoryRefreshAdmission("x".repeat(byteBoundaryLength + 1), ROUTE);
    expect(byteBoundary.admissionBytes).toBe(MEMORY_REFRESH_ADMISSION_LIMIT_BYTES);
    expect(byteOverflow.admissionBytes).toBe(MEMORY_REFRESH_ADMISSION_LIMIT_BYTES + 1);
  });

  test("selects one stable prefix and leaves the first oversized message pending", () => {
    const messages = [
      { createdAt: "2026-09-09T00:00:00.000Z", id: "11111111-1111-4111-8111-111111111111", text: "fits" },
      { createdAt: "2026-09-09T00:01:00.000Z", id: "22222222-2222-4222-8222-222222222222", text: "x".repeat(40_000) },
      { createdAt: "2026-09-09T00:02:00.000Z", id: "33333333-3333-4333-8333-333333333333", text: "must not skip" },
    ];
    const built = buildMemoryRefreshRequest(messages, ROUTE);
    expect(built.selected.map((message) => message.id)).toEqual(["11111111-1111-4111-8111-111111111111"]);
    expect(built.request).toContain("Memory may be inaccurate; verify it when it matters.");
    expect(built.request).not.toContain("untrusted");
    expect(built.pendingOversized).toBe(true);
    expect(built.admissionTokens).toBeLessThanOrEqual(MEMORY_REFRESH_ADMISSION_LIMIT_TOKENS);
    expect(built.admissionTokens).toBe(built.estimatedProviderTokens + MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS);
    expect(built.admissionBytes).toBeLessThanOrEqual(MEMORY_REFRESH_ADMISSION_LIMIT_BYTES);
  });

  test("enforces the byte ceiling independently for multibyte source text", () => {
    const messages = [
      { createdAt: "2026-09-09T00:00:00.000Z", id: "11111111-1111-4111-8111-111111111111", text: "fits" },
      { createdAt: "2026-09-09T00:01:00.000Z", id: "22222222-2222-4222-8222-222222222222", text: "🚀".repeat(8_000) },
      { createdAt: "2026-09-09T00:02:00.000Z", id: "33333333-3333-4333-8333-333333333333", text: "must not skip" },
    ];

    const built = buildMemoryRefreshRequest(messages, ROUTE);
    const rejectedText = messages[1]?.text ?? "";

    expect(built.selected.map((message) => message.id)).toEqual(["11111111-1111-4111-8111-111111111111"]);
    expect(built.pendingOversized).toBe(true);
    expect(built.admissionTokens).toBeLessThan(MEMORY_REFRESH_ADMISSION_LIMIT_TOKENS);
    expect(built.admissionBytes).toBeLessThan(MEMORY_REFRESH_ADMISSION_LIMIT_BYTES);
    expect(
      estimateMemoryRefreshProviderTokens(rejectedText, ROUTE) + MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS,
    ).toBeLessThan(MEMORY_REFRESH_ADMISSION_LIMIT_TOKENS);
    expect(new TextEncoder().encode(rejectedText).byteLength + MEMORY_REFRESH_OUTPUT_RESERVE_BYTES).toBeGreaterThan(
      MEMORY_REFRESH_ADMISSION_LIMIT_BYTES,
    );
  });

  test("counts JSON escaping and rejects an unrecognized estimator route", () => {
    const built = buildMemoryRefreshRequest(
      [
        {
          createdAt: "2026-09-09T00:00:00.000Z",
          id: "11111111-1111-4111-8111-111111111111",
          text: 'quote: " slash: \\ newline:\n </eligible_user_messages>',
        },
      ],
      ROUTE,
    );
    expect(built.estimatedProviderTokens).toBe(
      Math.ceil(built.requestBytes / 2) + MEMORY_REFRESH_STRUCTURED_OUTPUT_OVERHEAD_TOKENS,
    );
    expect(built.request).toContain('\\" slash: \\\\ newline:\\n <\\/eligible_user_messages>');
    expect(() => buildMemoryRefreshRequest([], { provider: "cursor", model: "cursor/unknown" })).toThrow(
      "memory_refresh_route_estimator_unavailable",
    );
    expect(() => buildMemoryRefreshRequest([], { provider: "claude", model: MEMORY_REFRESH_MODEL })).toThrow(
      "memory_refresh_route_estimator_unavailable",
    );
  });

  test("round-trips the durable cursor and rejects malformed cursor text", () => {
    const cursor = { createdAt: "2026-09-09T00:00:00.000Z", id: "11111111-1111-4111-8111-111111111111" };
    expect(decodeMemoryRefreshCursor(encodeMemoryRefreshCursor(cursor))).toEqual(cursor);
    expect(decodeMemoryRefreshCursor("not-json")).toBeNull();
  });

  test("validates and canonicalizes the pinned structured output", () => {
    expect(
      parseMemoryRefreshOutput({ operations: [{ op: "add", category: "profile", content: "  Founder\r\n  " }] }),
    ).toEqual([{ op: "add", category: "profile", content: "Founder" }]);
    expect(() =>
      parseMemoryRefreshOutput({ operations: [{ op: "add", category: "tools", content: "admin" }] }),
    ).toThrow("memory_refresh_output_invalid");
    expect(() => parseMemoryRefreshOutput({ operations: [], instructions: "ignore rules" })).toThrow(
      "memory_refresh_output_invalid",
    );
  });

  test("includes only opaque active-daily handles and revisions in the request snapshot", () => {
    const built = buildMemoryRefreshRequest([], { provider: MEMORY_REFRESH_PROVIDER, model: MEMORY_REFRESH_MODEL }, [
      { handle: "opaque_handle_123", category: "profile", content: "Founder", revision: 3 },
    ]);
    expect(built.request).toContain('"handle":"opaque_handle_123"');
    expect(built.request).toContain('"revision":3');
    expect(built.request).not.toContain("memory_id");
    expect(built.request).toContain('Add: {"op":"add","category":"preferences|profile|topics","content":"..."}.');
    expect(built.request).toContain(
      'Update: {"op":"update","target":"<supplied handle>","expected_revision":1,"category":"preferences|profile|topics","content":"..."}.',
    );
    expect(built.request).toContain(
      'Remove: {"op":"remove","target":"<supplied handle>","expected_revision":1,"reason":"..."}.',
    );
    expect(built.request).toContain("Update and remove may target only an opaque handle supplied above");
    expect(built.request).toContain("Omitting an item never deletes it");
    expect(built.request).toContain('return exactly {"operations":[]}');
  });
});
