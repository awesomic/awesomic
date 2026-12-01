import type { AgentSession } from "@/agent/session.ts";
import type { VideoSelectionContext } from "@/agent/video-selection-context.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectFilesTreeMode } from "@/project-files/agent-project-file-sync-contract.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import { readVideoStudioEnabled } from "@/video-studio/availability.ts";
import type { AgentTurnJobPayload } from "./agent-turn-contract.ts";

/** What the worker hands the runtime-config resolver for one turn. */
export interface AgentRuntimeConfigInput {
  session: AgentSession;
  payload: AgentTurnJobPayload;
  chatContextRoot?: string | null;
  videoContext?: VideoSelectionContext | null;
  /** The Admin -> Infra Video Studio switch, read for this turn. */
  videoStudioEnabled?: boolean;
  runtimeCapabilityPrompt?: string;
  cursorImagegenAvailable?: boolean;
  /** Where the turn runs; a runtime that cannot start a Studio MCP bundle is not offered its tools. */
  runtimeBackendKind?: RuntimeBackendKind;
  /** The turn works on its project Drive, not the host folder. */
  projectOnDrive?: boolean;
  /** Which project_files organize tools this turn's tree can serve (`projectFilesTreeMode`). */
  projectFilesTreeMode?: ProjectFilesTreeMode;
  /** The fail-closed turn author (`resolveTurnAudience`): whose personal Agent Tools may mount. */
  personalAuthorId: string | null;
}

/**
 * The Admin -> Infra switch, read once for the turn and failing closed: while Video Studio is off the
 * turn carries no canvas selection, exposes no video_studio tool and tells nobody to open the Video tab
 * (`runtime-config.ts`). `resolve` wins over the pool's row; with neither, the switch is off.
 */
export async function resolveTurnVideoStudio(input: {
  resolve?: () => Promise<boolean>;
  pool?: PgPool;
  queuedOrStoredVideoContext: VideoSelectionContext | null;
}): Promise<{ videoStudioEnabled: boolean; videoContext: VideoSelectionContext | null }> {
  const videoStudioEnabled = input.resolve
    ? await input.resolve()
    : input.pool
      ? await readVideoStudioEnabled(input.pool)
      : false;
  return { videoStudioEnabled, videoContext: videoStudioEnabled ? input.queuedOrStoredVideoContext : null };
}
