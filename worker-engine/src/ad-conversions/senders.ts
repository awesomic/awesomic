// Not in the open-source edition. Private source: same path.
// The open-source edition sends no ad conversions: no platform is ever configured.
import type { AdConversionSenders } from "./conversions.ts";

/** The fields core callers read. */
export interface AdConversionsConfig {
  linkedin: null;
}

export const NO_AD_CONVERSIONS: AdConversionsConfig = { linkedin: null };

export function loadAdConversionsConfig(_env: Record<string, string | undefined>): AdConversionsConfig {
  return NO_AD_CONVERSIONS;
}

export function adConversionSenders(_config: AdConversionsConfig): AdConversionSenders {
  return { linkedin: null };
}
