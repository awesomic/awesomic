import { describe, expect, test } from "bun:test";
import type { ProviderAuthSelectionRow } from "../../integrations/provider-subscription-store.ts";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
import { bindProviderAuthTerminalFailure } from "../agent-worker.ts";

const failureEnvelope: AgentEventEnvelope = {
  id: "10000000-0000-4000-8000-000000000001",
  session_id: "20000000-0000-4000-8000-000000000002",
  seq: 4,
  role: "system",
  message_type: "lifecycle",
  content: {
    type: "lifecycle",
    status: "error",
    error_code: "auth_expired",
  },
  parent_id: null,
  subagent_id: null,
  created_at: new Date("2026-07-27T21:00:00Z"),
};

const personalSelection: ProviderAuthSelectionRow = {
  id: "30000000-0000-4000-8000-000000000003",
  agent_session_id: failureEnvelope.session_id,
  message_id: "40000000-0000-4000-8000-000000000004",
  provider: "claude",
  auth_source: "user_subscription",
  selection_reason: null,
  actor_user_id_snapshot: "50000000-0000-4000-8000-000000000005",
  account_id_snapshot: "60000000-0000-4000-8000-000000000006",
  account_label_snapshot: "Personal Claude",
  auth_epoch_snapshot: "70000000-0000-4000-8000-000000000007",
  funding_source: "personal_subscription",
  created_at: "2026-07-27T21:00:00Z",
};

describe("worker-owned provider-auth terminal lifecycle", () => {
  test("binds a named personal failure to its immutable root without identity fields", () => {
    const bound = bindProviderAuthTerminalFailure(failureEnvelope, personalSelection);

    expect(bound.content).toEqual({
      type: "lifecycle",
      status: "error",
      auth_source: "user_subscription",
      provider: "claude",
      error_code: "auth_expired",
    });
    expect(bound.parent_id).toBe(personalSelection.message_id);
    const serialized = JSON.stringify(bound);
    expect(serialized).not.toContain(personalSelection.id);
    expect(serialized).not.toContain(personalSelection.account_id_snapshot);
    expect(serialized).not.toContain(personalSelection.account_label_snapshot);
    expect(serialized).not.toContain(personalSelection.auth_epoch_snapshot);
  });

  // Regression: a custom proxy turn whose address no longer resolves ends with
  // `proxy_url_invalid`, but the row was left without its provider, so the chat
  // could not name the failure and showed a bare `Failed` badge.
  test("binds a custom proxy failure the same way as a personal subscription failure", () => {
    const bound = bindProviderAuthTerminalFailure(
      { ...failureEnvelope, content: { type: "lifecycle", status: "error", error_code: "proxy_url_invalid" } },
      {
        ...personalSelection,
        provider: "codex",
        auth_source: "custom_proxy",
      },
    );

    expect(bound.content).toEqual({
      type: "lifecycle",
      status: "error",
      auth_source: "custom_proxy",
      provider: "codex",
      error_code: "proxy_url_invalid",
    });
    expect(bound.parent_id).toBe(personalSelection.message_id);
  });

  test("does not attribute Studio-funded failures to a personal account", () => {
    const bound = bindProviderAuthTerminalFailure(failureEnvelope, {
      ...personalSelection,
      auth_source: "studio",
      selection_reason: "explicit_studio_retry",
      account_id_snapshot: null,
      account_label_snapshot: null,
      auth_epoch_snapshot: null,
      funding_source: "studio",
    });

    expect(bound).toBe(failureEnvelope);
  });
});
