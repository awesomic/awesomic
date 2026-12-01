/**
 * agent/loop.ts — a turn's keychain reaches the provider and never the saved chat.
 *
 * Readable keychain values ride the agent's env, so anything it runs can print
 * them, and a browser login passes `$NAME_PASSWORD`'s value as tool input. The
 * loop masks every persisted event, every live delta and the turn's error.
 */

import { describe, expect, test } from "bun:test";
import {
  createTurnSecretMask,
  maskWithActiveTurnSecrets,
  REDACTED_KEYCHAIN_VALUE,
  registerActiveTurnSecretMask,
} from "@/shared/turn-secret-mask.ts";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
import { runAgentTurn } from "../loop.ts";
import type { NormalizedEvent } from "../providers/normalized-event.ts";
import type { AgentProvider, ProviderRunOpts, ProviderRunResult } from "../providers/provider.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000703";
const PASSWORD = "fake-staging-password-0123";
const MCP_BEARER = "mcp-user-bearer-0123";
const KEYCHAIN: { env: Record<string, string>; maskValues: string[]; chatMaskValues?: string[]; prompt: string } = {
  env: { STAGING_ADMIN_PASSWORD: PASSWORD },
  maskValues: [PASSWORD],
  prompt: "Keychain for this turn: STAGING_ADMIN_PASSWORD (project). Use `$NAME`.",
};

/**
 * The provider these Cursor-shaped turns run on. The open-source edition has no Cursor (its loop
 * branch is a stub there), so its copy runs the same turn on Codex.
 */
const TURN_PROVIDER: AgentProvider["id"] = (
  [
    "codex",
  ] as const
)[0];

function provider(
  seen: { opts?: ProviderRunOpts; activeMaskDuringTurn?: string },
  fail = false,
  PASSWORD: string = KEYCHAIN.maskValues[0] ?? "",
): AgentProvider {
  return {
    id: TURN_PROVIDER,
    run(opts: ProviderRunOpts): ProviderRunResult {
      seen.opts = opts;
      async function* events(): AsyncIterable<NormalizedEvent> {
        yield { type: "session.started", provider: TURN_PROVIDER, providerSessionId: "provider-session-k" };
        seen.activeMaskDuringTurn = maskWithActiveTurnSecrets(`sentry ${PASSWORD}`);
        // What a browser login tool call carries when the agent types the value.
        yield {
          type: "tool_use",
          toolName: "mcp__browser__fill",
          toolUseId: "tool-1",
          input: { selector: "#password", value: PASSWORD },
        };
        yield { type: "message.delta", messageId: "m1", textDelta: `typed ${PASSWORD}` };
        if (fail) throw new Error(`login script exited 1: PASSWORD=${PASSWORD}`);
        yield { type: "message", messageId: "m1", text: `typed ${PASSWORD}` } as NormalizedEvent;
        yield { type: "session.completed" };
      }
      return { events: events(), async interrupt() {} };
    },
  };
}

async function runTurn(fail = false, keychain: typeof KEYCHAIN = KEYCHAIN) {
  const seen: { opts?: ProviderRunOpts; activeMaskDuringTurn?: string } = {};
  const deltas: string[] = [];
  const turn = runAgentTurn({
    sessionId: SESSION_ID,
    sdkSessionId: null,
    provider: provider(seen, fail, keychain.maskValues[0]),
    cwd: "/tmp/loop-keychain",
    prompt: "log in and screenshot the dashboard",
    abortSignal: new AbortController().signal,
    watcherFactory: () => ({ async stop() {} }),
    sandbox: {} as never,
    keychain,
    onMessageDelta: (envelope) => deltas.push(envelope.textDelta),
  });
  const envelopes: AgentEventEnvelope[] = [];
  for await (const envelope of turn.events) envelopes.push(envelope);
  const done = await turn.done;
  return { seen, deltas, saved: JSON.stringify(envelopes), done };
}

describe("runAgentTurn — keychain", () => {
  test("a per-person MCP bearer is redacted by the same persisted-event mask", () => {
    const release = registerActiveTurnSecretMask(
      createTurnSecretMask([{ value: MCP_BEARER, replacement: REDACTED_KEYCHAIN_VALUE }]),
    );
    try {
      expect(maskWithActiveTurnSecrets(`Authorization: Bearer ${MCP_BEARER}`)).toContain(REDACTED_KEYCHAIN_VALUE);
      expect(maskWithActiveTurnSecrets(`Authorization: Bearer ${MCP_BEARER}`)).not.toContain(MCP_BEARER);
    } finally {
      release();
    }
  });
  test("the provider gets the keychain env and the agent paragraph, never a value in the prompt", async () => {
    const { seen } = await runTurn();
    expect(seen.opts?.keychainEnv).toEqual(KEYCHAIN.env);
    expect(seen.opts?.prompt).toContain(KEYCHAIN.prompt);
    expect(seen.opts?.prompt).not.toContain(PASSWORD);
  });

  test("a tool_use input carrying a keychain value is masked persisted and streamed", async () => {
    const { saved, deltas } = await runTurn();
    expect(saved).not.toContain(PASSWORD);
    expect(saved).toContain(`"value":"${REDACTED_KEYCHAIN_VALUE}"`);
    expect(deltas.join("")).not.toContain(PASSWORD);
    expect(deltas.join("")).toContain(REDACTED_KEYCHAIN_VALUE);
  });

  test("the turn's error is masked before the worker writes it anywhere", async () => {
    const { saved, done } = await runTurn(true);
    expect(saved).not.toContain(PASSWORD);
    expect(done.error?.message).toBe(`login script exited 1: PASSWORD=${REDACTED_KEYCHAIN_VALUE}`);
  });

  test("Sentry masks the value while the turn runs and lets go once it ends", async () => {
    const { seen } = await runTurn();
    expect(seen.activeMaskDuringTurn).toBe(`sentry ${REDACTED_KEYCHAIN_VALUE}`);
    expect(maskWithActiveTurnSecrets(PASSWORD)).toBe(PASSWORD);
  });

  test("a throw during turn setup leaves no mask active", () => {
    expect(() =>
      runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        provider: provider({}),
        cwd: "/tmp/loop-keychain",
        prompt: "never starts",
        abortSignal: new AbortController().signal,
        watcherFactory: () => {
          throw new Error("workspace watch failed");
        },
        sandbox: {} as never,
        keychain: KEYCHAIN,
      }),
    ).toThrow("workspace watch failed");
    expect(maskWithActiveTurnSecrets(PASSWORD)).toBe(PASSWORD);
  });

  test("a plain setting's value stays in chat but is masked in the error and in Sentry", async () => {
    const slug = "acmeteam";
    const plain = { env: { TEAM_SLUG: slug }, maskValues: [slug], chatMaskValues: [], prompt: KEYCHAIN.prompt };
    const ok = await runTurn(false, plain);
    expect(ok.saved).toContain(`typed ${slug}`);
    expect(ok.saved).not.toContain(REDACTED_KEYCHAIN_VALUE);
    expect(ok.deltas.join("")).toBe(`typed ${slug}`);
    expect(ok.seen.activeMaskDuringTurn).toBe(`sentry ${REDACTED_KEYCHAIN_VALUE}`);

    const failed = await runTurn(true, plain);
    expect(failed.done.error?.message).toBe(`login script exited 1: PASSWORD=${REDACTED_KEYCHAIN_VALUE}`);
    expect(maskWithActiveTurnSecrets(slug)).toBe(slug);
  });

  test("a short all-digit or all-letter password is masked in chat too", async () => {
    for (const password of ["428193650274", "hunterhunter"]) {
      const short = { env: { DB_PASSWORD: password }, maskValues: [password], chatMaskValues: [password], prompt: "" };
      const ok = await runTurn(false, short);
      expect(ok.saved).not.toContain(password);
      expect(ok.deltas.join("")).not.toContain(password);
      expect(ok.saved).toContain(`typed ${REDACTED_KEYCHAIN_VALUE}`);
    }
  });
});
