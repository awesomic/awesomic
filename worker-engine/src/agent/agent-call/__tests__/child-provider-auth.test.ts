import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import type { AgentProviderId } from "../../../shared/types/events.ts";
import { captureBillingAlerts } from "../../provider-auth/__tests__/billing-alert-capture.ts";
import { ProviderSubscriptionTurnError } from "../../provider-auth/errors.ts";
import { STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE } from "../../provider-auth/studio-provider-billing.ts";
import type { NormalizedEvent } from "../../providers/normalized-event.ts";
import type { AgentProvider, ProviderAuthInput, ProviderRunOpts } from "../../providers/provider.ts";
import { type AgentCallChildAuthRequest, type AgentCallChildProviderAuth, createAgentCallRunner } from "../runner.ts";

const PROXY_TOKEN = "proxy-secret-token-8c1f2e";
const PROXY_AUTH: ProviderAuthInput = {
  source: "custom_proxy",
  provider: "codex",
  baseUrl: "https://proxy.example.com/v1",
  token: PROXY_TOKEN,
  redactionValues: [PROXY_TOKEN],
};

function codexChild(handler: (opts: ProviderRunOpts) => AsyncIterable<NormalizedEvent>) {
  const runs: ProviderRunOpts[] = [];
  const provider: AgentProvider = {
    id: "codex",
    run(opts) {
      runs.push(opts);
      return { events: handler(opts), async interrupt() {} };
    },
  };
  return {
    runs,
    registry: {
      select(id: AgentProviderId): AgentProvider {
        if (id !== "codex") throw new Error(`missing provider ${id}`);
        return provider;
      },
    },
  };
}

async function* events(items: readonly NormalizedEvent[]): AsyncIterable<NormalizedEvent> {
  for (const item of items) yield item;
}

function proxyAuth() {
  const requests: AgentCallChildAuthRequest[] = [];
  const finalized: Array<Parameters<AgentCallChildProviderAuth["finalize"]>[0]> = [];
  const auth: AgentCallChildProviderAuth = {
    providerAuth: PROXY_AUTH,
    async finalize(outcome) {
      finalized.push(outcome);
    },
    abandon() {},
  };
  return {
    requests,
    finalized,
    async resolve(request: AgentCallChildAuthRequest) {
      requests.push(request);
      return auth;
    },
  };
}

describe("a sub-agent on the person's own proxy", () => {
  test("runs with its proxy, unbounded by Studio's balance, and never shows the token", async () => {
    const child = codexChild(() =>
      events([
        { type: "session.started", provider: "codex", model: "gpt-6.1-terra" },
        { type: "message", role: "assistant", text: `proxy said ${PROXY_TOKEN}` },
        { type: "session.completed", usage: { inputTokens: 10, outputTokens: 2 } },
      ]),
    );
    const auth = proxyAuth();
    const seen: NormalizedEvent[] = [];
    const runner = createAgentCallRunner({
      cwd: "/tmp/work",
      registry: child.registry,
      maxBudgetUsd: 0.5,
      resolveChildProviderAuth: auth.resolve,
      onEvent: (event) => seen.push(event),
    });

    const result = await runner.run(
      { occurrenceId: "occ-proxy", provider: "codex", model: "gpt-6.1-terra", prompt: "review" },
      { maxBudgetUsd: 0.2 },
    );

    expect(result.status).toBe("completed");
    expect(auth.requests).toHaveLength(1);
    expect(auth.requests[0]).toMatchObject({ occurrenceId: "occ-proxy", provider: "codex", model: "gpt-6.1-terra" });
    expect(child.runs[0]?.providerAuth).toBe(PROXY_AUTH);
    // The person's proxy pays: Studio's balance is no ceiling for this child, as for a root turn on it.
    expect(child.runs[0]?.maxBudgetUsd).toBeUndefined();
    expect(result.text).not.toContain(PROXY_TOKEN);
    expect(JSON.stringify(seen)).not.toContain(PROXY_TOKEN);
    expect(auth.finalized).toEqual([{ successful: true, errorMessage: null }]);
  });

  test("a failing proxy child reports its error without the token and closes its proxy turn", async () => {
    const child = codexChild(async function* () {
      yield { type: "session.started", provider: "codex" };
      throw new Error(`401 from proxy for Bearer ${PROXY_TOKEN}`);
    });
    const auth = proxyAuth();
    const runner = createAgentCallRunner({
      cwd: "/tmp/work",
      registry: child.registry,
      resolveChildProviderAuth: auth.resolve,
    });

    const result = await runner.run({ occurrenceId: "occ-proxy-401", provider: "codex", prompt: "review" });

    expect(result.status).toBe("failed");
    expect(result.errorMessage).toContain("401 from proxy");
    expect(result.errorMessage).not.toContain(PROXY_TOKEN);
    expect(auth.finalized).toHaveLength(1);
    expect(auth.finalized[0]?.successful).toBe(false);
    expect(auth.finalized[0]?.errorMessage).not.toContain(PROXY_TOKEN);
  });

  test("a child its proxy's kill switch stopped says why, and its proxy turn closes with that code", async () => {
    const auth = proxyAuth();
    const child = codexChild(async function* () {
      yield { type: "session.started", provider: "codex" };
      auth.requests[0]?.abortController.abort(
        new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderDisabled),
      );
      throw new Error("The operation was aborted.");
    });
    const runner = createAgentCallRunner({
      cwd: "/tmp/work",
      registry: child.registry,
      resolveChildProviderAuth: auth.resolve,
    });

    const result = await runner.run({ occurrenceId: "occ-proxy-off", provider: "codex", prompt: "review" });

    const disabled = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderDisabled).message;
    expect(result.status).toBe("failed");
    expect(result.errorMessage).toBe(disabled);
    expect(auth.finalized).toEqual([
      { successful: false, errorMessage: disabled, errorCode: ProviderSubscriptionErrorCode.ProviderDisabled },
    ]);
  });

  test("a kill switch that fires after the child finished leaves its answer and its account alone", async () => {
    const auth = proxyAuth();
    const child = codexChild(async function* () {
      yield { type: "session.started", provider: "codex" };
      yield { type: "message", role: "assistant", text: "done" };
      yield { type: "session.completed" };
      auth.requests[0]?.abortController.abort(
        new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderDisabled),
      );
    });
    const runner = createAgentCallRunner({
      cwd: "/tmp/work",
      registry: child.registry,
      resolveChildProviderAuth: auth.resolve,
    });

    const result = await runner.run({ occurrenceId: "occ-proxy-late-off", provider: "codex", prompt: "review" });

    expect(result.status).toBe("completed");
    expect(auth.finalized).toEqual([{ successful: true, errorMessage: null }]);
  });

  test("a proxy that cannot be used fails the child instead of silently billing Studio", async () => {
    const child = codexChild(() => events([{ type: "session.completed" }]));
    const runner = createAgentCallRunner({
      cwd: "/tmp/work",
      registry: child.registry,
      resolveChildProviderAuth: async () => {
        throw new Error("proxy_url_invalid");
      },
    });

    const result = await runner.run({ occurrenceId: "occ-proxy-invalid", provider: "codex", prompt: "review" });

    expect(result.status).toBe("failed");
    expect(result.errorMessage).toBe("proxy_url_invalid");
    expect(child.runs).toHaveLength(0);
  });

  test("without a proxy the child runs on Studio as before, held to its spend ceiling", async () => {
    const child = codexChild(() => events([{ type: "session.completed" }]));
    const runner = createAgentCallRunner({
      cwd: "/tmp/work",
      registry: child.registry,
      maxBudgetUsd: 0.5,
      resolveChildProviderAuth: async () => null,
    });

    await runner.run({ occurrenceId: "occ-studio", provider: "codex", prompt: "review" }, { maxBudgetUsd: 0.2 });

    expect(child.runs[0]?.providerAuth).toBeUndefined();
    expect(child.runs[0]?.maxBudgetUsd).toBe(0.2);
  });

  test("Studio's balance running out stops a Studio-funded child, never one on the person's proxy", async () => {
    const balance = new AbortController();
    balance.abort();
    const studioChild = codexChild(() => events([{ type: "session.completed" }]));
    const studioRunner = createAgentCallRunner({
      cwd: "/tmp/work",
      registry: studioChild.registry,
      resolveChildProviderAuth: async () => null,
    });
    const stopped = await studioRunner.run(
      { occurrenceId: "occ-studio-balance", provider: "codex", prompt: "review" },
      { studioBalanceExhausted: balance.signal },
    );
    expect(stopped.status).toBe("interrupted");
    expect(studioChild.runs).toHaveLength(0);

    const proxyChild = codexChild(() =>
      events([{ type: "message", role: "assistant", text: "done" }, { type: "session.completed" }]),
    );
    const proxyRunner = createAgentCallRunner({
      cwd: "/tmp/work",
      registry: proxyChild.registry,
      resolveChildProviderAuth: proxyAuth().resolve,
    });
    const ran = await proxyRunner.run(
      { occurrenceId: "occ-proxy-balance", provider: "codex", prompt: "review" },
      { studioBalanceExhausted: balance.signal },
    );
    expect(ran).toMatchObject({ status: "completed", text: "done" });
  });

  test("a proxy turn whose closing misses the stop deadline is contained before the runner returns", async () => {
    const child = codexChild((opts) =>
      (async function* () {
        yield { type: "session.started", provider: "codex" } as NormalizedEvent;
        await new Promise<void>((resolve) =>
          opts.abortSignal.addEventListener("abort", () => resolve(), { once: true }),
        );
      })(),
    );
    let abandoned = 0;
    const runner = createAgentCallRunner({
      cwd: "/tmp/work",
      registry: child.registry,
      stopDeadlineMs: 30,
      resolveChildProviderAuth: async () => ({
        providerAuth: PROXY_AUTH,
        // An egress restore that never answers.
        finalize: () => new Promise<void>(() => undefined),
        abandon: () => {
          abandoned += 1;
        },
      }),
    });
    const stop = new AbortController();
    const running = runner.run(
      { occurrenceId: "occ-hung", provider: "codex", prompt: "review" },
      {
        abortSignal: stop.signal,
      },
    );
    while (child.runs.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    stop.abort();

    expect((await running).status).toBe("interrupted");
    expect(abandoned).toBe(1);
  });
});

describe("a sub-agent refused because the account paying for it ran out of money", () => {
  // Production 2026-11-06..10: 29 Studio-paid Claude helper runs ended on
  // "Credit balance is too low", shown on the sub-agent card and handed to the
  // parent agent verbatim. Codex's words for the same thing, on the same path:
  const OUT_OF_CREDIT = "Quota exceeded. Check your plan and billing details.";

  function outOfCreditChild() {
    return codexChild(() =>
      events([
        { type: "session.started", provider: "codex" },
        { type: "session.error", message: OUT_OF_CREDIT, recoverable: true, providerOrigin: true },
      ]),
    );
  }

  let alerts: ReturnType<typeof captureBillingAlerts>;
  beforeEach(() => {
    alerts = captureBillingAlerts();
  });
  afterEach(() => alerts.restore());

  test("on Studio's account, the card and the parent agent read Studio's copy", async () => {
    const child = outOfCreditChild();
    const seen: NormalizedEvent[] = [];
    const runner = createAgentCallRunner({ cwd: "/tmp/work", registry: child.registry, onEvent: (e) => seen.push(e) });

    const result = await runner.run({ occurrenceId: "occ-studio-credit", provider: "codex", prompt: "review" });

    expect(result.status).toBe("failed");
    expect(result.errorMessage).toBe(STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE);
    const errored = seen.find((event) => event.type === "subagent.errored");
    expect(errored).toMatchObject({ message: STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE });
    expect(alerts.lines).toHaveLength(1);
    expect(alerts.lines[0]).toMatchObject({ provider: "codex", occurrence_id: "occ-studio-credit", session_id: null });
  });

  test("on the person's own proxy, the provider's words stay theirs", async () => {
    const child = outOfCreditChild();
    const auth = proxyAuth();
    const runner = createAgentCallRunner({
      cwd: "/tmp/work",
      registry: child.registry,
      resolveChildProviderAuth: auth.resolve,
    });

    const result = await runner.run({ occurrenceId: "occ-proxy-credit", provider: "codex", prompt: "review" });

    expect(result.status).toBe("failed");
    expect(result.errorMessage).toBe(OUT_OF_CREDIT);
    expect(alerts.lines).toHaveLength(0);
  });
});
