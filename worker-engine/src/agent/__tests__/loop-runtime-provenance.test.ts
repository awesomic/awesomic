/**
 * agent/loop.ts — the transcript's "where this ran" line appears once per turn.
 *
 * These cases take a per-run `mkdtemp` root, so they are runner-safe and
 * claimed in `scripts/ci-test-suites.ts`.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/default-models.ts";
import {
  PROVIDER_AUTH_SOURCES,
  PROVIDER_SUBSCRIPTION_PROVIDERS,
} from "../../integrations/provider-subscription-contract.ts";
import type { AgentEventEnvelope, FileWritePayload, ProviderInitSummary } from "../../shared/types/events.ts";
import { runAgentTurn } from "../loop.ts";
import type { NormalizedEvent } from "../providers/normalized-event.ts";
import type { AgentProvider, ProviderRunOpts, ProviderRunResult } from "../providers/provider.ts";
import type { WorkspaceWatcher } from "../workspace.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";
let cwd = "";

beforeAll(async () => {
  cwd = await mkdtemp(join(tmpdir(), "somic-runtime-provenance-"));
});
afterAll(async () => {
  await rm(cwd, { recursive: true, force: true });
});

function fakeWatcher(): { factory: (cwd: string, onFileWrite: (e: FileWritePayload) => void) => WorkspaceWatcher } {
  return {
    factory: () => ({
      async stop() {},
    }),
  };
}

function fakeProvider(
  id: AgentProvider["id"],
  handler: (opts: ProviderRunOpts) => AsyncIterable<NormalizedEvent>,
): AgentProvider {
  return {
    id,
    run(opts: ProviderRunOpts): ProviderRunResult {
      return {
        events: handler(opts),
        async interrupt() {
          opts.abortSignal.dispatchEvent(new Event("abort"));
        },
      };
    },
  };
}

async function* normalizedEvents(items: readonly NormalizedEvent[]): AsyncIterable<NormalizedEvent> {
  for (const item of items) yield item;
}

async function drain(stream: AsyncGenerator<AgentEventEnvelope>): Promise<AgentEventEnvelope[]> {
  const out: AgentEventEnvelope[] = [];
  for await (const e of stream) out.push(e);
  return out;
}

describe("runAgentTurn — runtime provenance once per turn", () => {

  // Every provider that carries an auth lifecycle, under every auth source, goes
  // through the same two emit sites; one table keeps a provider- or
  // source-specific regression from restoring a doubled or missing line.
  for (const providerId of PROVIDER_SUBSCRIPTION_PROVIDERS) {
    for (const authSource of PROVIDER_AUTH_SOURCES) {
      test(`names the runtime once when a ${providerId} turn on ${authSource} auth also attaches its init summary`, async () => {
        const providerInit: ProviderInitSummary = {
          provider: providerId,
          model: DEFAULT_MODEL_BY_PROVIDER[providerId],
          tool_count: 1,
          tool_names: ["Read"],
          mcp_server_count: 0,
          mcp_server_names: [],
        };
        const provider = fakeProvider(providerId, () =>
          normalizedEvents([
            { type: "session.started", provider: providerId, providerSessionId: "sdk-init", providerInit },
            { type: "session.completed" },
          ]),
        );
        const turn = runAgentTurn({
          sessionId: SESSION_ID,
          sdkSessionId: null,
          provider,
          cwd,
          prompt: "hello",
          abortSignal: new AbortController().signal,
          watcherFactory: fakeWatcher().factory,
          includeProviderInitSummary: true,
          providerAuthSource: authSource,
          runtimeBackendKind: "vercel",
        });
        const events = await drain(turn.events);
        await turn.done;

        const running = events.filter((event) => (event.content as { status?: unknown }).status === "running");
        const named = running.filter(
          (event) => (event.content as { runtime_backend?: unknown }).runtime_backend === "vercel",
        );
        expect(named).toHaveLength(1);
        expect(running[0]).toBe(named[0]);
        expect(running.some((event) => (event.content as { provider_init?: unknown }).provider_init)).toBe(true);
      });
    }
  }

  test("names the runtime on the auth lifecycle when a resumed Studio-auth Claude turn emits no other", async () => {
    // The auth lifecycle suppresses session.started, so on a resumed turn
    // without an init summary it is the turn's only running lifecycle.
    const provider = fakeProvider("claude", () =>
      normalizedEvents([
        { type: "session.started", provider: "claude", providerSessionId: "sdk-init" },
        { type: "session.completed" },
      ]),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: "sdk-init",
      provider,
      cwd,
      prompt: "continue",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
      providerAuthSource: "studio",
      runtimeBackendKind: "vercel",
    });
    const events = await drain(turn.events);
    await turn.done;

    const running = events.filter((event) => (event.content as { status?: unknown }).status === "running");
    expect(running.map((event) => (event.content as { runtime_backend?: unknown }).runtime_backend)).toEqual([
      "vercel",
    ]);
  });
});
