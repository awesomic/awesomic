/**
 * Run entity and lifecycle status types.
 * READ-ONLY: Created in Phase 0, imported by all streams.
 */

import { RUN_STATUS, type RunStatus } from "../message-status.ts";
import type { RoleSlug } from "./agent.ts";

export type { RunStatus };
export { RUN_STATUS };

export interface RunConfig {
  task_id: string;
  role: RoleSlug;
  idempotency_key: string;
  session_id: string;
  payload: Record<string, unknown>;
}

export interface Run {
  id: string;
  task_id: string;
  status: RunStatus;
  current_step_id: string | null;
  idempotency_key: string;
  session_id: string;
  role: RoleSlug;
  created_at?: Date;
  started_at: Date;
  ended_at: Date | null;
  error: string | null;
  parent_run_id: string | null;
  revision_feedback: string | null;
}
