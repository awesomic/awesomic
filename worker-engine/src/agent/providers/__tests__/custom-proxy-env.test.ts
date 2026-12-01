import { afterEach, describe, expect, test } from "bun:test";
import { CUSTOM_PROXY_TOKEN_MAX_LENGTH } from "@/integrations/provider-subscription-contract.ts";
import { appendCliDiagnosticForAuth, redactCustomProxyDiagnostics } from "../custom-proxy-env.ts";
import {
  formatProviderCliExitError,
  ProviderCliRunCollector,
  type ProviderCliRunDiagnostic,
  setProviderCliRunDiagnosticLoggerForTest,
} from "../provider-cli-run-diagnostics.ts";
import { MAX_SANDBOX_CLI_DIAGNOSTIC_CHARS } from "../sandbox-cli-diagnostics.ts";

// Deliberately matches none of the generic secret shapes in
// `redactSandboxCliDiagnostics` (no `Bearer `, `sbx_`, `rt_` or `sk-` form),
// so only the exact-token pass can keep it out of a diagnostic. A token that
// the generic rules also catch would make these tests pass for the wrong reason.
const TOKEN = "not-a-real-token-proxy-fixture-value";
const PROXY_AUTH = {
  source: "custom_proxy",
  provider: "claude",
  baseUrl: "https://proxy.example.com",
  token: TOKEN,
  redactionValues: [TOKEN],
} as const;

/**
 * The leak shape is not a contiguous token: the old formatter inserted a newline
 * between chunks, so the token sat in the diagnostic one character apart and was
 * recoverable by deleting it. Strip whitespace before asserting absence, or the
 * assertion passes while the secret is still readable.
 */
/** A token at exactly the accepted maximum, readable so gitleaks does not flag it. */
function maxLengthToken(): string {
  return "not-a-real-token-fixture-".repeat(50).slice(0, CUSTOM_PROXY_TOKEN_MAX_LENGTH);
}

function squashed(text: string): string {
  return text.replace(/\s+/g, "");
}

/** Feed the CLI's stderr through the seam the way a lane does, chunk by chunk. */
function accumulate(chunks: readonly string[]): string {
  return chunks.reduce((current, chunk) => appendCliDiagnosticForAuth(current, chunk, PROXY_AUTH), "");
}

describe("appendCliDiagnosticForAuth — a token split across stderr chunks", () => {
  // The bug this pins: chunk boundaries fall at arbitrary bytes, so redacting
  // each chunk alone never matches, and the formatter's newline between chunks
  // used to leave the whole token in the accumulator one character apart.
  test("is redacted at every split point, including mid-token", () => {
    const stderr = `error: upstream rejected Authorization=${TOKEN} for request 42`;
    for (let cut = 1; cut < stderr.length; cut += 1) {
      const accumulated = accumulate([stderr.slice(0, cut), stderr.slice(cut)]);
      expect(accumulated).not.toContain(TOKEN);
      // The newline is what defeated the old implementation, so a token that is
      // merely broken by one is still a leak.
      expect(squashed(accumulated)).not.toContain(TOKEN);
    }
  });

  test("is redacted when the token itself straddles three chunks", () => {
    const head = TOKEN.slice(0, 9);
    const mid = TOKEN.slice(9, 21);
    const tail = TOKEN.slice(21);
    const accumulated = accumulate([`start ${head}`, mid, `${tail} end`]);
    expect(accumulated).not.toContain(TOKEN);
    expect(squashed(accumulated)).not.toContain(TOKEN);
    expect(accumulated).toContain("start");
    expect(accumulated).toContain("end");
  });

  test("is redacted one character at a time", () => {
    const accumulated = accumulate([...`boom ${TOKEN} done`]);
    expect(accumulated).not.toContain(TOKEN);
    expect(squashed(accumulated)).not.toContain(TOKEN);
  });

  test("keeps ordinary diagnostics readable and still scrubs generic secret shapes", () => {
    const accumulated = accumulate(["codex: connection reset", " retrying with Bearer abc.def-123"]);
    expect(accumulated).toContain("codex: connection reset");
    expect(accumulated).toContain("Bearer [REDACTED]");
    expect(accumulated).not.toContain("abc.def-123");
  });

  test("a non-proxy turn is untouched by the proxy path", () => {
    expect(appendCliDiagnosticForAuth("first", "second", undefined)).toBe("first\nsecond");
  });

  test("redactCustomProxyDiagnostics still replaces a contiguous token", () => {
    expect(redactCustomProxyDiagnostics(`x ${TOKEN} y`, PROXY_AUTH)).toBe("x [REDACTED] y");
  });
});

describe("every sink that reads the accumulator", () => {
  afterEach(() => setProviderCliRunDiagnosticLoggerForTest(null));

  // The accumulator is the one seam the lanes append through, so proving the
  // token is absent there and then following it into each sink covers all of
  // them: the structured logger, the durable onCliDiagnostic entry, and the
  // chat-facing exit error.
  test("never receives a token that arrived split across chunks", () => {
    const stderr = `codex: 401 from proxy, sent Authorization=${TOKEN}`;
    const cut = stderr.indexOf(TOKEN) + 11; // lands mid-token
    const accumulated = accumulate([stderr.slice(0, cut), stderr.slice(cut)]);
    expect(accumulated).not.toContain(TOKEN);

    const logged: ProviderCliRunDiagnostic[] = [];
    setProviderCliRunDiagnosticLoggerForTest((entry) => logged.push(entry));
    const durable: ProviderCliRunDiagnostic[] = [];
    const collector = new ProviderCliRunCollector({ provider: "codex", runtime: "sandbox", model: "gpt-5" });
    collector.addStderrBytes(stderr.length);
    const entry = collector.finalizeAndEmit(
      { exit_code: 1, outcome: "fail", terminal_event: "process_exit", diagnostics: accumulated },
      (e) => durable.push(e),
    );
    if (!entry) throw new Error("collector did not finalize");

    // Logger payload.
    expect(logged).toHaveLength(1);
    expect(squashed(JSON.stringify(logged[0]))).not.toContain(TOKEN);
    expect(squashed(logged[0]?.diagnostics ?? "")).not.toContain(TOKEN);
    // Durable session entry.
    expect(durable).toHaveLength(1);
    expect(squashed(JSON.stringify(durable[0]))).not.toContain(TOKEN);
    // Thrown/chat error. It carries metadata only, which this pins.
    const message = formatProviderCliExitError("Codex", entry);
    expect(squashed(message)).not.toContain(TOKEN);
    expect(message).not.toContain(accumulated);
  });
});

describe("the 1200-character diagnostic cap", () => {
  // The cap keeps the TAIL, and the two halves of a split token are adjacent in
  // the byte stream, so a token prefix is always in the region truncation
  // preserves rather than the region it evicts. These lock that in: a long
  // diagnostic cannot strand half a token where a later chunk can no longer
  // match it. If a future change reorders redaction and truncation, or makes the
  // accumulator drop its tail, this fails.
  test("cannot strand half a token, at any chunk boundary of a long stream", () => {
    const stream = `${"noise ".repeat(400)}auth=${TOKEN} tail${" more".repeat(100)}`;
    expect(stream.length).toBeGreaterThan(2400); // comfortably past the cap
    for (let cut = 1; cut < stream.length; cut += 7) {
      let accumulated = appendCliDiagnosticForAuth("", stream.slice(0, cut), PROXY_AUTH);
      accumulated = appendCliDiagnosticForAuth(accumulated, stream.slice(cut), PROXY_AUTH);
      expect(squashed(accumulated)).not.toContain(TOKEN);
    }
  });

  // Redaction must run BEFORE the display bound. This places the token so it
  // straddles the truncation boundary: a build that truncated first would evict
  // the token's opening characters, leaving a fragment the exact-token pass can
  // no longer match. Verified to fail against that ordering.
  test("redacts before truncating, even when the token straddles the cap boundary", () => {
    const token = maxLengthToken();
    const auth = { ...PROXY_AUTH, token, redactionValues: [token] };
    const chunk = `${"a".repeat(1000)}${token}${"b".repeat(400)}`;
    expect(chunk.length - MAX_SANDBOX_CLI_DIAGNOSTIC_CHARS).toBeGreaterThan(1000);
    expect(chunk.length - MAX_SANDBOX_CLI_DIAGNOSTIC_CHARS).toBeLessThan(1000 + token.length);
    const accumulated = appendCliDiagnosticForAuth("", chunk, auth);
    expect(accumulated.length).toBeLessThanOrEqual(MAX_SANDBOX_CLI_DIAGNOSTIC_CHARS);
    expect(squashed(accumulated)).not.toContain(token);
    for (let i = 0; i + 64 <= token.length; i += 64) {
      expect(squashed(accumulated)).not.toContain(token.slice(i, i + 64));
    }
  });

  // The invariant that makes the above possible at all. A token longer than the
  // window can never be matched, whatever the ordering, so the accepted input
  // bound has to stay under it. This fails if either constant moves the wrong way.
  test("the accepted token maximum stays strictly below the diagnostic window", () => {
    expect(CUSTOM_PROXY_TOKEN_MAX_LENGTH).toBeLessThan(MAX_SANDBOX_CLI_DIAGNOSTIC_CHARS);
  });

  test("a maximum-length token is still fully redacted when split across chunks", () => {
    const token = maxLengthToken();
    expect(token).toHaveLength(CUSTOM_PROXY_TOKEN_MAX_LENGTH);
    const auth = { ...PROXY_AUTH, token, redactionValues: [token] };
    const stream = `${"noise ".repeat(300)}auth=${token} tail`;
    for (const cut of [
      1,
      900,
      stream.indexOf(token) + 1,
      stream.indexOf(token) + token.length - 1,
      stream.length - 1,
    ]) {
      let accumulated = appendCliDiagnosticForAuth("", stream.slice(0, cut), auth);
      accumulated = appendCliDiagnosticForAuth(accumulated, stream.slice(cut), auth);
      expect(squashed(accumulated)).not.toContain(token);
    }
  });
});
