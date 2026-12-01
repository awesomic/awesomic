// Not in the open-source edition. Private source: same path.
// The open-source edition sends no ads conversions: the config is never loaded.

// biome-ignore lint/suspicious/noExplicitAny: hidden type (edition stub rule 3).
export type OpenAiAdsConfig = any;

export function loadOpenAiAdsConfig(
  _env: Record<string, string | undefined>,
  _publicAppUrl: string | undefined,
): OpenAiAdsConfig | null {
  return null;
}
