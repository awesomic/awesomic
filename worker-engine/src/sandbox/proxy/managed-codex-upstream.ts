// Not in the open-source edition. Private source: same path.
//
// The managed Codex upstream is an Awesomic Cloud feature. In this edition every OpenAI request goes
// to OpenAI with the instance's own key, which is the standard branch of the full edition.
import type { PgPool } from "@/db/pool.ts";
import { loadConfigSafe, type WorkerConfig } from "@/shared/config.ts";

export interface OpenAiUpstream {
  origin: string;
  apiKey: string;
  route: string;
}

export type ResolveOpenAiUpstream = (scope: {
  sessionId: string | null;
  turnId: string | null;
}) => Promise<OpenAiUpstream>;

export function getManagedCodexUpstream(_config: unknown): Omit<OpenAiUpstream, "route"> | null {
  return null;
}

export function createOpenAiUpstreamResolver(
  pool: PgPool,
  config: Partial<Pick<WorkerConfig, "openAiApiKey">> = loadConfigSafe(),
): ResolveOpenAiUpstream {
  return async ({ sessionId }) => {
    if (sessionId) {
      const result = await pool.query("SELECT provider_options FROM agent_sessions WHERE id = $1", [sessionId]);
      if (!result.rows[0]) throw new Error("Codex route session is unavailable");
    }
    return { origin: "https://api.openai.com", apiKey: config.openAiApiKey ?? "", route: "standard" };
  };
}
