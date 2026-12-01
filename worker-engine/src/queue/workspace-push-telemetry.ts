import { TURN_TIMING_FIELD_NAMES, type TurnTimingMarks } from "@/agent/turn-timing.ts";
import { isRunnerRuntimeProvider, type RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import type { WorkspaceBridgeResult } from "@/sandbox/file-bridge.ts";
import { readWorkspacePushProvenance } from "@/sandbox/workspace-push-provenance.ts";
import type { TurnTimingPayload } from "@/shared/types/events.ts";

export type WorkspacePushMode = NonNullable<TurnTimingPayload["workspace_push_mode"]>;
export type WorkspacePushCompletion = NonNullable<TurnTimingPayload["workspace_push_completion"]>;

export interface WorkspacePushTelemetry {
  mode: WorkspacePushMode;
  completion: WorkspacePushCompletion;
  skipReason: string | null;
}

/**
 * "Reused" means a previous turn already seeded this exact runtime session.
 * Vercel's lease manager knows that directly (`warmLeaseCheckout.reused`). A
 * persistent runner has no such signal — `isPersistent` is a static property of
 * the lane, true on a VM's very first turn — so the only evidence is the host
 * provenance receipt the previous push wrote for the same runtime session id.
 * The bridge re-checks that receipt before trusting it either way.
 */
export function workspaceRuntimeWasReused(
  runtimeBackendKind: RuntimeBackendKind,
  sandbox: Pick<SandboxHandle, "isPersistent" | "runtimeSessionId">,
  vercelWarmLeaseReused: boolean,
  priorRuntimeSessionId: string | null,
): boolean {
  if (runtimeBackendKind === "vercel") return vercelWarmLeaseReused;
  if (!isRunnerRuntimeProvider(runtimeBackendKind)) return false;
  const runtimeSessionId = sandbox.runtimeSessionId;
  return (
    sandbox.isPersistent === true && typeof runtimeSessionId === "string" && runtimeSessionId === priorRuntimeSessionId
  );
}

export async function resolveWorkspaceRuntimeReuse(input: {
  runtimeBackendKind: RuntimeBackendKind;
  sandbox: Pick<SandboxHandle, "isPersistent" | "runtimeSessionId">;
  vercelWarmLeaseReused: boolean;
  cwdPath: string;
  chatContextRoot: string | null;
}): Promise<boolean> {
  const priorRuntimeSessionId = isRunnerRuntimeProvider(input.runtimeBackendKind)
    ? ((await readWorkspacePushProvenance(input.cwdPath, input.chatContextRoot))?.runtimeSessionId ?? null)
    : null;
  return workspaceRuntimeWasReused(
    input.runtimeBackendKind,
    input.sandbox,
    input.vercelWarmLeaseReused,
    priorRuntimeSessionId,
  );
}

/** The bridge result fields this telemetry reads; the rest of the result is irrelevant here. */
export type WorkspacePushTelemetrySource = Pick<WorkspaceBridgeResult, "completion" | "skipped">;

/**
 * Which seed path a turn takes. A sandbox that requires a canonical restore
 * always restores; otherwise a reused warm lease pushes incrementally and a
 * cold one pushes in full.
 */
export function resolveWorkspacePushMode(input: {
  restoreRequired: boolean;
  warmLeaseReused: boolean;
}): WorkspacePushMode {
  if (input.restoreRequired) return "restore";
  return input.warmLeaseReused ? "incremental" : "full";
}

/**
 * The single skipped reason that best explains a seed, so one indexable value
 * can stand in for the whole counter map.
 *
 * Highest count wins. Ties resolve on the lexicographically smaller key so the
 * same map always reports the same reason regardless of insertion order.
 */
export function dominantPushSkipReason(skipped: Record<string, number> | null | undefined): string | null {
  if (!skipped) return null;
  let dominant: string | null = null;
  let dominantCount = 0;
  for (const [reason, count] of Object.entries(skipped)) {
    if (!Number.isFinite(count) || count <= 0) continue;
    if (count > dominantCount || (count === dominantCount && dominant !== null && reason < dominant)) {
      dominant = reason;
      dominantCount = count;
    }
  }
  return dominant;
}

/**
 * Turn a seed outcome into the marks the operator log reader reads. A push that threw or was
 * swallowed leaves no result, which is reported as `incomplete` rather than
 * omitted — an absent mark is indistinguishable from a turn that never seeded.
 */
export function resolveWorkspacePushTelemetry(
  mode: WorkspacePushMode,
  pushed: WorkspacePushTelemetrySource | null | undefined,
): WorkspacePushTelemetry {
  return {
    mode,
    completion: pushed?.completion ?? "incomplete",
    skipReason: dominantPushSkipReason(pushed?.skipped),
  };
}

/** Everything a seed's telemetry reads from the bridge result. */
export type WorkspaceSeedTelemetrySource = WorkspacePushTelemetrySource &
  Pick<WorkspaceBridgeResult, "count" | "bytes">;

/**
 * Write the complete description of one workspace seed.
 *
 * A turn can seed twice — the initial lease, then a replacement after the
 * sandbox vanishes — and the second seed must overwrite all of the first one's
 * marks or the turn reports a mode, size and duration that disagree. Keeping the
 * whole set in one owner is what stops a caller from replacing some and not
 * others; splitting it across call sites is precisely how that drift happened.
 *
 * `durationMs` is optional because the initial seed times itself in a `finally`,
 * so its duration is recorded even when the seed never returns a result.
 */
export function markWorkspaceSeedTelemetry(
  marks: TurnTimingMarks,
  input: {
    mode: WorkspacePushMode;
    seeded: WorkspaceSeedTelemetrySource | null | undefined;
    durationMs?: number;
  },
): void {
  if (input.durationMs !== undefined) {
    marks.mark(TURN_TIMING_FIELD_NAMES.workspacePushMs, input.durationMs);
  }
  if (input.seeded) {
    marks.mark(TURN_TIMING_FIELD_NAMES.workspacePushFiles, input.seeded.count);
    marks.mark(TURN_TIMING_FIELD_NAMES.workspacePushBytes, input.seeded.bytes);
  }
  const telemetry = resolveWorkspacePushTelemetry(input.mode, input.seeded);
  marks.mark(TURN_TIMING_FIELD_NAMES.workspacePushMode, telemetry.mode);
  marks.mark(TURN_TIMING_FIELD_NAMES.workspacePushCompletion, telemetry.completion);
  marks.mark(TURN_TIMING_FIELD_NAMES.workspacePushSkipReason, telemetry.skipReason);
}
