// Not in the open-source edition. Private source: same path.
// The thin core runs only on Vercel, which this edition never selects: every turn stays classic.
import type { ProviderSessionCore } from "@/agent/session.ts";
import { PROVIDER_SESSION_CORE_OPTION } from "@/agent/session.ts";
import { EditionUnavailableError } from "../ee/edition-unavailable.ts";

export type EffectiveAgentCore = "classic" | "thin";

export function providerSessionCoreFromOptions(
  providerOptions: Readonly<Record<string, unknown>>,
): ProviderSessionCore | null {
  const value = providerOptions[PROVIDER_SESSION_CORE_OPTION];
  return value === "classic" || value === "thin" ? value : null;
}

export function resolveThinTurnRouting(input: { providerSessionId: string | null; [key: string]: unknown }): {
  effectiveCore: EffectiveAgentCore;
  providerSessionId: string | null;
} {
  return { effectiveCore: "classic", providerSessionId: input.providerSessionId };
}

export function createThinProvider(..._args: unknown[]): never {
  throw new EditionUnavailableError("ee-cloud-runtime", "createThinProvider");
}

/** Every turn is classic here, so the skills always go with the prompt. */
export function promptSkillsForTurn<T>(input: {
  effectiveCore: EffectiveAgentCore;
  provider: string;
  chatContextRoot: string | null;
  skills: T;
}): T | [] {
  return input.skills;
}

/** Every turn is classic here, so the capability seed always runs. */
export function suppressesCapabilitySeed(_input: {
  usesThinCore: boolean;
  provider: string;
  hasChatContext: boolean;
}): boolean {
  return false;
}
