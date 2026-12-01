// Not in the open-source edition. Private source: same path.
// The open-source edition records and sends no ads leads.
import type { OpenAiAdsConfig } from "./config.ts";

export type SendLeadCreated = (lead: unknown) => Promise<unknown>;

export function openAiAdsLeadSender(
  _config: OpenAiAdsConfig | null,
  _fetchImpl?: typeof fetch,
): SendLeadCreated | null {
  return null;
}

export async function recordOpenAiAdsLeadFromRequest(
  _pool: unknown,
  _req: Request,
  _userId: string,
  _send: SendLeadCreated | null,
): Promise<void> {}
