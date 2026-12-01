/**
 * Single source of the `video_graph_updated` project event.
 *
 * Four independent emitters publish this event — the HTTP graph routes, the
 * video generation worker, the MCP Video Studio stdio server, and the sandbox
 * broker proxy — and every one of them used to inline the same literal type
 * string plus the same snake_case payload keys (AGENTS.md § Non-negotiable implementation rules: a wire-visible
 * literal crossing a producer/consumer boundary gets exactly one name).
 *
 * `origin_client_mutation_id` is the OPTIONAL echo marker: the client that
 * issued a graph save can recognise its own event and skip the conflict path.
 * It is null for every server- or agent-originated change, which is what keeps a
 * genuine remote edit a conflict. Old clients ignore the extra key and old
 * servers simply never send it, so both mixed-version directions stay safe.
 */
import type { ProjectEvent } from "../events/project-event-bus.ts";

/** Wire type string shared by every emitter and the UI event dispatch. */
export const VIDEO_GRAPH_UPDATED_EVENT_TYPE = "video_graph_updated" as const;

/** snake_case wire payload — API responses stay snake_case (AGENTS.md § Non-negotiable implementation rules). */
export type VideoGraphUpdatedEventPayload = {
  video_project_id: string;
  current_revision: number;
  focus_shot_id: string | null;
  /** Mutation id of the client save that caused this change; null when server/agent originated. */
  origin_client_mutation_id: string | null;
};

export type VideoGraphUpdatedEvent = ProjectEvent & {
  type: typeof VIDEO_GRAPH_UPDATED_EVENT_TYPE;
  payload: VideoGraphUpdatedEventPayload;
};

export interface VideoGraphUpdatedEventInput {
  videoProjectId: string;
  currentRevision: number;
  focusShotId: string | null;
  /**
   * Only the client-issued graph save passes this. Omit (or pass null) for
   * server- and agent-originated writes so the client still treats them as
   * remote changes.
   */
  originClientMutationId?: string | null;
}

/** Build the one canonical `video_graph_updated` envelope every emitter publishes. */
export function buildVideoGraphUpdatedEvent(input: VideoGraphUpdatedEventInput): VideoGraphUpdatedEvent {
  return {
    type: VIDEO_GRAPH_UPDATED_EVENT_TYPE,
    payload: {
      video_project_id: input.videoProjectId,
      current_revision: input.currentRevision,
      focus_shot_id: input.focusShotId,
      origin_client_mutation_id: input.originClientMutationId ?? null,
    },
  };
}
