import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScriptedTurnAuthorization } from "./scripted-turns.ts";
import { resolveSubstitutionConfig, type SubstitutionDescriptor } from "./substituted-cli.ts";

export const PROVIDER_AUTH_STAGING_FAKE_PROVIDER_ENABLED_ENV = "PROVIDER_AUTH_STAGING_FAKE_PROVIDER_ENABLED";
export const SOMIC_SCRIPTED_TURNS_ENV = "SOMIC_SCRIPTED_TURNS";
export const SOMIC_SCRIPTED_TURN_MODE_ENV = "SOMIC_SCRIPTED_TURN_MODE";
export const SOMIC_SCRIPTED_TURN_CRASH_AFTER_EVENTS_ENV = "SOMIC_SCRIPTED_TURN_CRASH_AFTER_EVENTS";
export const SOMIC_SCRIPTED_TURN_CONTRACT_PATH_ENV = "SOMIC_SCRIPTED_TURN_CONTRACT_PATH";
export const SOMIC_SCRIPTED_TURN_CONSUMPTION_PATH_ENV = "SOMIC_SCRIPTED_TURN_CONSUMPTION_PATH";
export const SOMIC_SCRIPTED_TURN_CONTRACT_SHA256_ENV = "SOMIC_SCRIPTED_TURN_CONTRACT_SHA256";
export const SOMIC_SCRIPTED_TURN_SCRIPT_SHA256_ENV = "SOMIC_SCRIPTED_TURN_SCRIPT_SHA256";
export const SOMIC_SCRIPTED_TURN_CREDENTIAL_SHA256_ENV = "SOMIC_SCRIPTED_TURN_CREDENTIAL_SHA256";
export const SOMIC_SCRIPTED_TURN_ARTIFACT_PATH_ENV = "SOMIC_SCRIPTED_TURN_ARTIFACT_PATH";
export const SOMIC_SCRIPTED_TURN_HOLD_MS_ENV = "SOMIC_SCRIPTED_TURN_HOLD_MS";
export const SOMIC_SCRIPTED_TURN_FIXTURE_ENV = "SOMIC_SCRIPTED_TURN_FIXTURE";
export const PROVIDER_AUTH_CLEANUP_FAULT_INJECTION_ENV = "PROVIDER_AUTH_CLEANUP_FAULT_INJECTION";
export const PROVIDER_AUTH_STAGING_FAKE_COMMAND_ENV = "SOMIC_PROVIDER_AUTH_STAGING_FAKE_COMMAND";
export const PROVIDER_AUTH_STAGING_FAKE_EXPECTED_HASH_ENV = "SOMIC_FAKE_EXPECTED_SHA256";
export const PROVIDER_AUTH_STAGING_FAKE_PROVIDER_ENV = "SOMIC_FAKE_PROVIDER";
export const PROVIDER_AUTH_STAGING_FAKE_MODE_ENV = "SOMIC_FAKE_PROVIDER_MODE";
export const PROVIDER_AUTH_STAGING_FAKE_FILENAME = "staging-fake-provider.ts";
/** Host source, never the legacy staging-fake config module. */
export const SCRIPTED_TURN_EXECUTABLE_SOURCE_FILENAME = "staging-fake-provider-cli.ts";
/** Private per-turn target; distinct from the source and the legacy fake filename. */
export const SCRIPTED_TURN_EXECUTABLE_TARGET_FILENAME = "scripted-provider-cli.ts";
export const SCRIPTED_TURN_MODES = ["success", "mid_turn_crash", "zero_events", "quota", "expired_auth"] as const;
export type ScriptedTurnMode = (typeof SCRIPTED_TURN_MODES)[number];
export const SCRIPTED_TURN_FIXTURES = [
  "none",
  "s1_large_transient",
  "s1_large_transient_notice",
  "s1_large_structural",
] as const;
export type ScriptedTurnFixture = (typeof SCRIPTED_TURN_FIXTURES)[number];
export const PROVIDER_AUTH_STAGING_FAKE_MODES = [
  "success",
  "auth_error",
  "rate_limit",
  "timeout",
  "cancel",
  "crash",
  "malformed_refresh",
  "concurrent_refresh",
] as const;

const SCRIPTED_TURN_CONTRACT_FILENAME = "scripted-turn-contract";
const SCRIPTED_TURN_ARTIFACT_PATH = /^scripted-[a-f0-9-]{36}\.txt$/;
const SCRIPTED_PERSONAL_TURN_HOLD_MS = 1_000;

export function providerAuthStagingFakeEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env[PROVIDER_AUTH_STAGING_FAKE_PROVIDER_ENABLED_ENV] === "true";
}

/** Boolean-only boot observable; malformed values are inert here and rejected at turn admission. */
export function scriptedTurnsEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env[PROVIDER_AUTH_STAGING_FAKE_PROVIDER_ENABLED_ENV] === "true" && env[SOMIC_SCRIPTED_TURNS_ENV] === "true";
}

export interface ScriptedTurnConfig {
  mode: ScriptedTurnMode;
  crashAfterEvents: number | null;
  fixture?: ScriptedTurnFixture;
}

/**
 * The scripted-turn half of the shared substitution protocol. `onDisabled` is
 * `null` because a disabled flag or a non-test project must fall through to the
 * real claude/codex/opencode CLI instead of failing the turn.
 */
export const SCRIPTED_TURN_DESCRIPTOR: SubstitutionDescriptor<ScriptedTurnAuthorization> = {
  id: "scripted-turns",
  authorizationLabel: "Scripted turn",
  lifecycleLabel: "Scripted-turn",
  enabledEnvs: [PROVIDER_AUTH_STAGING_FAKE_PROVIDER_ENABLED_ENV, SOMIC_SCRIPTED_TURNS_ENV],
  modeEnv: SOMIC_SCRIPTED_TURN_MODE_ENV,
  modes: SCRIPTED_TURN_MODES,
  count: {
    env: SOMIC_SCRIPTED_TURN_CRASH_AFTER_EVENTS_ENV,
    mode: "mid_turn_crash",
    fallback: 2,
    min: 1,
    max: 3,
    read: (authorization) => authorization.crashAfterEvents,
  },
  onDisabled: "null",
  sourceFilename: SCRIPTED_TURN_EXECUTABLE_SOURCE_FILENAME,
  targetFilename: SCRIPTED_TURN_EXECUTABLE_TARGET_FILENAME,
  contractFilename: SCRIPTED_TURN_CONTRACT_FILENAME,
  hostRootPrefix: join(tmpdir(), "awesomic-scripted-turns-"),
  consumptionPrefix: ".scripted-turn-contract-",
  processEnv: {
    contractPath: SOMIC_SCRIPTED_TURN_CONTRACT_PATH_ENV,
    consumptionPath: SOMIC_SCRIPTED_TURN_CONSUMPTION_PATH_ENV,
    contractSha256: SOMIC_SCRIPTED_TURN_CONTRACT_SHA256_ENV,
    scriptSha256: SOMIC_SCRIPTED_TURN_SCRIPT_SHA256_ENV,
  },
  extraAuthorizationChecks: (authorization) =>
    SCRIPTED_TURN_ARTIFACT_PATH.test(authorization.artifactPath) &&
    (SCRIPTED_TURN_FIXTURES as readonly string[]).includes(authorization.fixture ?? "none"),
  extraProcessEnv: (authorization) => ({
    [PROVIDER_AUTH_STAGING_FAKE_PROVIDER_ENV]: authorization.provider,
    [SOMIC_SCRIPTED_TURN_ARTIFACT_PATH_ENV]: authorization.artifactPath,
    [SOMIC_SCRIPTED_TURN_FIXTURE_ENV]: authorization.fixture ?? "none",
    ...(authorization.credentialSha256
      ? {
          [SOMIC_SCRIPTED_TURN_CREDENTIAL_SHA256_ENV]: authorization.credentialSha256,
          // Keep a personal fake credential materialized long enough for the
          // runner's concurrent jobs to exercise the real account fence.
          ...(authorization.provider === "claude"
            ? { [SOMIC_SCRIPTED_TURN_HOLD_MS_ENV]: String(SCRIPTED_PERSONAL_TURN_HOLD_MS) }
            : {}),
        }
      : {}),
  }),
};

/**
 * This is deliberately a host-side authorization boundary. `isTestProject` is
 * loaded from the persisted project row by the worker; no guest env, prompt,
 * or provider input participates in the decision.
 */
export function resolveScriptedTurnConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  isTestProject: boolean,
): ScriptedTurnConfig | null {
  const config = resolveSubstitutionConfig(SCRIPTED_TURN_DESCRIPTOR, env, isTestProject);
  if (!config) return null;
  const rawFixture = env[SOMIC_SCRIPTED_TURN_FIXTURE_ENV] ?? "none";
  if (!(SCRIPTED_TURN_FIXTURES as readonly string[]).includes(rawFixture)) {
    throw new Error(`${SOMIC_SCRIPTED_TURN_FIXTURE_ENV} is invalid`);
  }
  const fixture = rawFixture as ScriptedTurnFixture;
  if (fixture !== "none" && config.mode !== "success") {
    throw new Error(`${SOMIC_SCRIPTED_TURN_FIXTURE_ENV} is only valid for success`);
  }
  return { mode: config.mode as ScriptedTurnMode, crashAfterEvents: config.count, fixture };
}

export function providerAuthStagingFakeMode(
  env: Readonly<Record<string, string | undefined>> = process.env,
): (typeof PROVIDER_AUTH_STAGING_FAKE_MODES)[number] | null {
  const value = env[PROVIDER_AUTH_STAGING_FAKE_MODE_ENV];
  return (PROVIDER_AUTH_STAGING_FAKE_MODES as readonly string[]).includes(value ?? "")
    ? (value as (typeof PROVIDER_AUTH_STAGING_FAKE_MODES)[number])
    : null;
}

export function providerAuthCleanupFaultInjectionEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return providerAuthStagingFakeEnabled(env) && env[PROVIDER_AUTH_CLEANUP_FAULT_INJECTION_ENV] === "true";
}
