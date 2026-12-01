import { describe, expect, test } from "bun:test";
import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import {
  PERSONAL_CODEX_CONTENTION_DEFER_REASON,
  ProviderAccountContentionDeferredError,
  resolvePersonalCodexContention,
} from "../provider-account-contention.ts";

const selection: ProviderAuthSelectionRow = {
  id: "10000000-0000-4000-8000-000000000001",
  agent_session_id: "20000000-0000-4000-8000-000000000002",
  message_id: "30000000-0000-4000-8000-000000000003",
  provider: "codex",
  auth_source: "user_subscription",
  selection_reason: null,
  actor_user_id_snapshot: "40000000-0000-4000-8000-000000000004",
  account_id_snapshot: "50000000-0000-4000-8000-000000000005",
  account_label_snapshot: "Personal Codex",
  auth_epoch_snapshot: "60000000-0000-4000-8000-000000000006",
  funding_source: "personal_subscription",
  created_at: "2026-08-04T00:00:00Z",
};

describe("personal Codex contention", () => {
  test("defers typed lock contention with a bounded deterministic cadence", () => {
    const error = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AccountInUse);
    const decision = resolvePersonalCodexContention({
      selection,
      streamError: error,
      doneError: null,
      activeProviderAuthTurn: false,
      aborted: false,
      nowMs: 10_000,
      maxWaitMs: 30_000,
      retryDelayMs: 5_000,
      deferral: undefined,
    });

    expect(decision).toEqual({
      kind: "defer",
      error,
      waitAgeMs: 0,
      retryAt: new Date(15_000),
    });
    expect(
      new ProviderAccountContentionDeferredError(decision as Extract<typeof decision, { kind: "defer" }>),
    ).toMatchObject({
      retryAt: new Date(15_000),
      waitAgeMs: 0,
    });
  });

  test("expires from durable first-defer state and leaves provider limits terminal", () => {
    const accountBusy = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AccountInUse);
    expect(
      resolvePersonalCodexContention({
        selection,
        streamError: null,
        doneError: accountBusy,
        activeProviderAuthTurn: false,
        aborted: false,
        nowMs: 40_000,
        maxWaitMs: 30_000,
        retryDelayMs: 5_000,
        deferral: {
          reason: PERSONAL_CODEX_CONTENTION_DEFER_REASON,
          first_deferred_at: new Date(10_000),
          not_before: new Date(15_000),
          count: 6,
          prepared: false,
        },
      }),
    ).toEqual({ kind: "terminal", error: accountBusy, waitAgeMs: 30_000 });

    expect(
      resolvePersonalCodexContention({
        selection,
        streamError: new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderLimit),
        doneError: null,
        activeProviderAuthTurn: false,
        aborted: false,
        nowMs: 10_000,
        maxWaitMs: 30_000,
        retryDelayMs: 5_000,
      }),
    ).toBeNull();
  });

  test("never defers Studio, Claude, cancelled, or already-materialized turns", () => {
    const error = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AccountInUse);
    const base = {
      selection,
      streamError: error,
      doneError: null,
      activeProviderAuthTurn: false,
      aborted: false,
      nowMs: 10_000,
      maxWaitMs: 30_000,
      retryDelayMs: 5_000,
    };
    expect(resolvePersonalCodexContention({ ...base, selection: { ...selection, provider: "claude" } })).toBeNull();
    expect(resolvePersonalCodexContention({ ...base, selection: { ...selection, auth_source: "studio" } })).toBeNull();
    expect(resolvePersonalCodexContention({ ...base, aborted: true })).toBeNull();
    expect(resolvePersonalCodexContention({ ...base, activeProviderAuthTurn: true })).toBeNull();
  });
});
