// Not in the open-source edition. Private source: same path.
// The registry still lists a Cursor entry; selecting it fails closed like an unconfined Cursor turn.
import { AgentFilesystemConfinementUnavailableError } from "@/runtime/agent-filesystem-policy.ts";
import type { AgentProvider, ProviderRunOpts, ProviderRunResult } from "../provider.ts";

export class CursorProvider implements AgentProvider {
  readonly id = "cursor" as const;

  constructor(_options: Record<string, unknown> = {}) {}

  run(_opts: ProviderRunOpts): ProviderRunResult {
    throw new AgentFilesystemConfinementUnavailableError(
      "AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE: Cursor is not in the open-source edition",
    );
  }
}
