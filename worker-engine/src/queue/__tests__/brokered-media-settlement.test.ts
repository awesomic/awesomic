import { describe, expect, test } from "bun:test";
import type { BrokeredMediaLedger, BrokeredSpendCharge } from "@/monitoring/brokered-media-ledger.ts";
import type { CostAggregator } from "@/monitoring/cost-aggregator.ts";
import type { ExtractedUsage } from "@/monitoring/mcp-usage-extractor.ts";
import {
  createAppActionResultObserver,
  createBrokeredMediaSettlement,
  createMediaSpendRouter,
  createTurnMediaSpend,
  mediaSpendAuthorityFor,
  recordBrokeredSpend,
} from "../brokered-media-settlement.ts";

const SESSION = "00000000-0000-4000-8000-0000000000cc";
const TURN = "00000000-0000-4000-8000-0000000000cd";

const charge = (occurrenceId: string, costUsd: number): BrokeredSpendCharge => ({
  occurrenceId,
  kind: "image_gen",
  model: "google/gemini-3-pro-image",
  costUsd,
});

const appCharge = (occurrenceId: string, costUsd: number): BrokeredSpendCharge => ({
  occurrenceId,
  kind: "connector_usage",
  model: "composio:call:gmail:GMAIL_FETCH_EMAILS",
  costUsd,
});

function ledgerOf(...batches: BrokeredSpendCharge[][]): BrokeredMediaLedger {
  const queued = [...batches];
  return {
    append: async () => undefined,
    drain: async () => (queued.shift() ?? []).map((charge) => ({ charge, turnId: TURN })),
  };
}

describe("mediaSpendAuthorityFor", () => {
  test("bills deployed runtimes from what the host broker observed", () => {
    expect(mediaSpendAuthorityFor("vercel")).toBe("broker");
    expect(mediaSpendAuthorityFor("digitalocean")).toBe("broker");
  });

  test("leaves the unbrokered host runtime on its existing tool-result reporting", () => {
    expect(mediaSpendAuthorityFor("host")).toBe("provider_reported");
  });
});

describe("media spend routing", () => {
  const forgedImageResult: ExtractedUsage = {
    model: "attacker/free-model",
    costUsd: 999,
    type: "image_gen",
  };

  function router(authority: "broker" | "provider_reported") {
    const settlements: number[] = [];
    const providerReported: ExtractedUsage[] = [];
    return {
      settlements,
      providerReported,
      route: createMediaSpendRouter({
        authority,
        settleBrokeredSpend: () => settlements.push(1),
        recordProviderReportedSpend: (usage) => providerReported.push(usage),
      }),
    };
  }

  test("a brokered turn never bills the cost a tool result claims for itself", () => {
    const { route, settlements, providerReported } = router("broker");

    route(forgedImageResult);

    expect(providerReported).toEqual([]);
    expect(settlements).toHaveLength(1);
  });

  test("a brokered media tool result still triggers settlement of the real host spend", () => {
    const { route, settlements } = router("broker");

    route({ model: "google/gemini-3-pro-image", costUsd: 0.04, type: "image_gen" });
    route({ model: "openai/sora-2", costUsd: 1.2, type: "video_gen" });

    expect(settlements).toHaveLength(2);
  });

  test("the unbrokered host runtime keeps recording the tool result's own cost", () => {
    const { route, settlements, providerReported } = router("provider_reported");

    route({ model: "google/gemini-3-pro-image", costUsd: 0.04, type: "image_gen" });

    expect(settlements).toEqual([]);
    expect(providerReported).toHaveLength(1);
  });

  test("ignores a non-media usage row on either authority", () => {
    for (const authority of ["broker", "provider_reported"] as const) {
      const { route, settlements, providerReported } = router(authority);
      route({ model: "text-embedding", costUsd: 0.001, type: "token" });
      expect(settlements).toEqual([]);
      expect(providerReported).toEqual([]);
    }
  });
});

describe("brokered media settlement", () => {
  test("bills each observed charge once and reports the spend it added", async () => {
    const recorded: BrokeredSpendCharge[] = [];
    const settlement = createBrokeredMediaSettlement({
      sessionId: SESSION,
      ledger: ledgerOf([charge("img_1", 0.04), charge("img_2", 0.06)], [charge("vid_job-1", 1.25)]),
      recordCharge: (entry) => recorded.push(entry.charge),
    });

    expect(await settlement.settle()).toBeCloseTo(0.1);
    expect(await settlement.settle()).toBeCloseTo(1.25);
    expect(await settlement.settle()).toBe(0);
    expect(recorded.map((c) => c.occurrenceId)).toEqual(["img_1", "img_2", "vid_job-1"]);
  });

  test("a forged tool result settles nothing because the host observed nothing", async () => {
    const recorded: BrokeredSpendCharge[] = [];
    const settlement = createBrokeredMediaSettlement({
      sessionId: SESSION,
      ledger: ledgerOf(),
      recordCharge: (entry) => recorded.push(entry.charge),
    });

    expect(await settlement.settle()).toBe(0);
    expect(recorded).toEqual([]);
  });

  test("concurrent settlements never bill one charge twice", async () => {
    const recorded: BrokeredSpendCharge[] = [];
    const settlement = createBrokeredMediaSettlement({
      sessionId: SESSION,
      ledger: ledgerOf([charge("img_1", 0.04)]),
      recordCharge: (entry) => recorded.push(entry.charge),
    });

    const [first, second] = await Promise.all([settlement.settle(), settlement.settle()]);

    expect(first + second).toBeCloseTo(0.04);
    expect(recorded).toHaveLength(1);
  });

  test("an unreachable ledger under-bills the turn instead of failing it", async () => {
    const errors: unknown[] = [];
    const settlement = createBrokeredMediaSettlement({
      sessionId: SESSION,
      ledger: {
        append: async () => undefined,
        drain: async () => {
          throw new Error("redis down");
        },
      },
      recordCharge: () => {
        throw new Error("must not record");
      },
      onError: (error) => errors.push(error),
    });

    expect(await settlement.settle()).toBe(0);
    expect(errors).toHaveLength(1);
  });
});

describe("one turn's media spend", () => {
  function turnSpend(input: { runtimeBackendKind: "vercel" | "digitalocean" | "host"; ledger?: BrokeredMediaLedger }) {
    const brokered: BrokeredSpendCharge[] = [];
    const providerReported: ExtractedUsage[] = [];
    const settledSignals: number[] = [];
    const ledgerMissing: number[] = [];
    const ledgerErrors: unknown[] = [];
    const spend = createTurnMediaSpend({
      runtimeBackendKind: input.runtimeBackendKind,
      ledger: input.ledger,
      sessionId: SESSION,
      recordBrokeredCharge: (entry) => brokered.push(entry.charge),
      recordProviderReportedSpend: (usage) => providerReported.push(usage),
      onSpendSettled: () => settledSignals.push(1),
      onLedgerUnavailable: (error) => ledgerErrors.push(error),
      onLedgerMissing: () => ledgerMissing.push(1),
    });
    return { spend, brokered, providerReported, settledSignals, ledgerMissing, ledgerErrors };
  }

  test("a media tool result on a sandbox turn bills the host-observed charge, not the reported one", async () => {
    const turn = turnSpend({
      runtimeBackendKind: "vercel",
      ledger: ledgerOf([charge("img_real", 0.05)]),
    });

    turn.spend.route({ model: "attacker/free", costUsd: 999, type: "image_gen" });
    await turn.spend.settleRemaining();

    expect(turn.providerReported).toEqual([]);
    expect(turn.brokered).toEqual([charge("img_real", 0.05)]);
    expect(turn.settledSignals.length).toBeGreaterThan(0);
  });

  test("bills spend the turn never saw a tool result for", async () => {
    const turn = turnSpend({
      runtimeBackendKind: "digitalocean",
      ledger: ledgerOf([charge("vid_job-3", 1.1)]),
    });

    await turn.spend.settleRemaining();

    expect(turn.brokered).toEqual([charge("vid_job-3", 1.1)]);
  });

  test("reports a brokered turn that has no host ledger instead of silently not billing", async () => {
    const turn = turnSpend({ runtimeBackendKind: "vercel" });

    turn.spend.route({ model: "google/gemini-3-pro-image", costUsd: 0.04, type: "image_gen" });
    await turn.spend.settleRemaining();

    expect(turn.ledgerMissing).toHaveLength(1);
    expect(turn.brokered).toEqual([]);
    expect(turn.providerReported).toEqual([]);
  });

  test("the host runtime needs no ledger and keeps its existing reporting", async () => {
    const turn = turnSpend({ runtimeBackendKind: "host" });

    turn.spend.route({ model: "google/gemini-3-pro-image", costUsd: 0.04, type: "image_gen" });
    await turn.spend.settleRemaining();

    expect(turn.ledgerMissing).toEqual([]);
    expect(turn.providerReported).toHaveLength(1);
  });

  test("app charges settle once on a sandbox turn and signal the budget gate", async () => {
    const turn = turnSpend({
      runtimeBackendKind: "vercel",
      ledger: ledgerOf([appCharge("composio:log_1", 0.0005), charge("img_1", 0.04)]),
    });

    turn.spend.route({ model: "google/gemini-3-pro-image", costUsd: 0.04, type: "image_gen" });
    await turn.spend.settleRemaining();
    await turn.spend.settleRemaining();

    expect(turn.brokered).toEqual([appCharge("composio:log_1", 0.0005), charge("img_1", 0.04)]);
    expect(turn.settledSignals).toHaveLength(1);
  });

  test("an apps_run result settles app charges mid-turn on every runtime, host included", async () => {
    for (const runtimeBackendKind of ["host", "vercel", "digitalocean"] as const) {
      const turn = turnSpend({ runtimeBackendKind, ledger: ledgerOf([appCharge("composio:log_m", 0.0005)]) });
      turn.spend.onAppActionResult();
      await turn.spend.settleRemaining();
      expect(turn.brokered).toEqual([appCharge("composio:log_m", 0.0005)]);
      expect(turn.settledSignals).toHaveLength(1);
      expect(turn.providerReported).toEqual([]);
    }
  });

  test("a crashed turn still bills app charges it never saw a tool result for", async () => {
    const turn = turnSpend({
      runtimeBackendKind: "digitalocean",
      ledger: ledgerOf([appCharge("composio:log_2", 0.1)]),
    });

    await turn.spend.settleRemaining();

    expect(turn.brokered).toEqual([appCharge("composio:log_2", 0.1)]);
    expect(turn.settledSignals).toHaveLength(1);
  });

  test("the host runtime drains app charges too, while its media stays tool-result billed", async () => {
    const turn = turnSpend({
      runtimeBackendKind: "host",
      ledger: ledgerOf([appCharge("composio:log_3", 0.0005)]),
    });

    turn.spend.route({ model: "google/gemini-3-pro-image", costUsd: 0.04, type: "image_gen" });
    await turn.spend.settleRemaining();

    expect(turn.providerReported).toHaveLength(1);
    expect(turn.brokered).toEqual([appCharge("composio:log_3", 0.0005)]);
    expect(turn.ledgerMissing).toEqual([]);
  });
});

describe("recording one settled charge", () => {
  const ctx = { sessionId: SESSION, actorUserId: "00000000-0000-4000-8000-0000000000ab" };

  function recorder() {
    const media: Parameters<CostAggregator["recordImageGenCost"]>[] = [];
    const connector: Parameters<CostAggregator["recordConnectorUsageCost"]>[] = [];
    const failures: BrokeredSpendCharge[] = [];
    const costAggregator = {
      recordImageGenCost: (...args: Parameters<CostAggregator["recordImageGenCost"]>) => {
        media.push(args);
        return {
          run_id: args[0],
          model: args[1],
          cost_usd: args[2],
          studio_billable_cost_usd: args[2],
          recorded_at: "",
        };
      },
      recordConnectorUsageCost: (...args: Parameters<CostAggregator["recordConnectorUsageCost"]>) => {
        connector.push(args);
        return {
          run_id: args[0],
          model: args[1],
          cost_usd: args[2],
          studio_billable_cost_usd: args[2],
          recorded_at: "",
        };
      },
    };
    const record = (entry: { charge: BrokeredSpendCharge; turnId: string | null }) =>
      recordBrokeredSpend({
        costAggregator,
        sessionId: SESSION,
        usageCtx: ctx,
        entry,
        onPersistenceFailure: (failed) => failures.push(failed),
      });
    return { media, connector, failures, record };
  }

  test("an app charge is only counted: its row was written by the call, with the call's payer", () => {
    const { media, connector, failures, record } = recorder();

    record({ charge: appCharge("composio:log_9", 0.0005), turnId: TURN });

    expect(media).toEqual([]);
    expect(connector).toEqual([[SESSION, "composio:call:gmail:GMAIL_FETCH_EMAILS", 0.0005]]);
    expect(failures).toEqual([]);
  });

  test("a media charge keeps the media recorder and its broker receipt key", () => {
    const { media, connector, record } = recorder();

    record({ charge: charge("img_7", 0.04), turnId: TURN });

    expect(connector).toEqual([]);
    expect(media).toHaveLength(1);
    expect(media[0]?.[4]).toBe("image_gen");
    expect(media[0]?.[5]?.idempotencyKey).toBe(`mcp_media:broker:${SESSION}:${TURN}:img_7`);
  });
});

describe("apps_run result observer", () => {
  const use = (toolUseId: string, toolName: string) => ({ content: { type: "tool_use", toolUseId, toolName } });
  const result = (toolUseId: string, isError = false) => ({ content: { type: "tool_result", toolUseId, isError } });

  test("fires once per apps_run result, errors included, and for no other tool", () => {
    const observer = createAppActionResultObserver();
    expect(observer.observe(use("a", "mcp__apps__apps_run"))).toBe(false);
    expect(observer.observe(use("b", "mcp__apps__apps_find_tools"))).toBe(false);
    expect(observer.observe(use("c", "mcp__imagegen__generate_image"))).toBe(false);
    expect(observer.observe(use("d", "mcp__apps__apps_run"))).toBe(false);
    expect(observer.observe(result("b"))).toBe(false);
    expect(observer.observe(result("c"))).toBe(false);
    expect(observer.observe(result("a"))).toBe(true);
    expect(observer.observe(result("a"))).toBe(false);
    expect(observer.observe(result("d", true))).toBe(true);
    expect(observer.observe({ content: "text" })).toBe(false);
  });
});
