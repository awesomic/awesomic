/**
 * Parity guard for `AGENT_TURN_FAILURE_CAUSES` (events.ts), mirrored by hand
 * in `ui/src/api/agent-session.ts` — the same duplicated-mirror pattern as
 * `CONTEXT_COMPACTION_ERROR_CODES`. Editing one copy without the other would
 * let the worker persist a `cause_code` the UI's valibot schema rejects
 * (dropping the whole error envelope) or silently fails to render.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AGENT_TURN_FAILURE_CAUSES,
  ROUTE_REFUSED_MESSAGE_PREFIX,
  WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX,
} from "@/shared/types/events.ts";

const WORKER_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const REPO_ROOT = join(WORKER_ROOT, "..");
const UI_AGENT_SESSION_PATH = join(REPO_ROOT, "ui", "src", "api", "agent-session.ts");

function extractConstArray(source: string, constName: string, filePath: string): string[] {
  const marker = `export const ${constName} = [`;
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`missing "${constName}" in ${filePath}`);
  const end = source.indexOf("] as const", start);
  if (end === -1) throw new Error(`unterminated "${constName}" array in ${filePath}`);
  const body = source.slice(start + marker.length, end);
  return [...body.matchAll(/"([a-z_]+)"/g)].map((match) => match[1] as string);
}

describe("AGENT_TURN_FAILURE_CAUSES wire parity", () => {
  // `route_refused_before_provider` (issue #1797) is the one member that does
  // not describe something breaking. Every other value is a failure of a turn
  // that started; this one means the capability contract refused the selection
  // before provider execution, so nothing ran and nothing was charged. It was
  // added deliberately — the taxonomy this test guards had no way to say
  // "we declined to run it", so every refusal landed on `unclassified` and the
  // designer was told their generation failed and its retries were exhausted.
  // `custom_proxy_auth_rejected` was added for the same reason: a person's own
  // proxy refusing its token showed as the model provider's raw 401, with no
  // hint that the fix is reconnecting the proxy. `provider_capacity` names
  // Codex's "model is at capacity" answer so the turn can resume later instead
  // of ending; it is the cause the continuation reads, so it is wire-visible.
  // `sandbox_unavailable` names a Vercel Sandbox that could not be acquired
  // before the provider started (#1870): nothing ran, and without it every
  // such outage — and the breaker stop row after three of them — was unattributed.
  // `studio_provider_billing_exhausted` names Studio's own provider account
  // running out of money (2026-11-06: 3.5 days of customer turns ending on a
  // raw "Credit balance is too low" that read as the customer's own billing,
  // and filed under "other" in admin Errors). `studio_provider_circuit_open`
  // names a Talent brief turn held back while that account keeps refusing
  // (#4707): nothing was contacted, and the brief offers its form instead.
  test("pins the exact 16 closed-enum values (no silent taxonomy growth)", () => {
    expect(AGENT_TURN_FAILURE_CAUSES).toEqual([
      "workspace_restore_failed",
      "workspace_context_incomplete",
      "provider_replay_refused",
      "sandbox_stream_closed",
      "provider_process_exit",
      "provider_setup_failed",
      "turn_limit_reached",
      "retry_refused_unsafe",
      "post_turn_finalization_failed",
      "route_refused_before_provider",
      "custom_proxy_auth_rejected",
      "provider_capacity",
      "studio_provider_billing_exhausted",
      "studio_provider_circuit_open",
      "sandbox_unavailable",
      "unclassified",
    ]);
  });

  test("the UI mirror (ui/src/api/agent-session.ts) lists the exact same values in the exact same order", () => {
    const uiSource = readFileSync(UI_AGENT_SESSION_PATH, "utf-8");
    const uiValues = extractConstArray(uiSource, "AGENT_TURN_FAILURE_CAUSES", UI_AGENT_SESSION_PATH);
    expect(uiValues).toEqual([...AGENT_TURN_FAILURE_CAUSES]);
  });
});

/** Worker-side literals remain pinned so persisted diagnoses cannot drift. */
describe("ROUTE_REFUSED_MESSAGE_PREFIX wire parity", () => {
  test("pins the exact reserved opening", () => {
    expect(ROUTE_REFUSED_MESSAGE_PREFIX).toBe("Studio did not send this to a provider");
  });
});

describe("WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX wire parity", () => {
  test("pins the exact reserved opening", () => {
    expect(WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX).toBe("This generation could not start");
  });

  test("the UI mirror shows the same opening the worker writes", () => {
    const uiSource = readFileSync(UI_AGENT_SESSION_PATH, "utf-8");
    expect(uiSource).toContain(
      `export const WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX = ${JSON.stringify(WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX)};`,
    );
  });
});
