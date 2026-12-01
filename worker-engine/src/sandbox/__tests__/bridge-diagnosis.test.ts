import { describe, expect, test } from "bun:test";

import {
  bridgeLimits,
  buildWorkspaceBridgeDiagnosis,
  countContextFailures,
  newBridgeDiagnosisSupportId,
  WORKSPACE_BRIDGE_CONTEXT_INCOMPLETE_CODE,
  WORKSPACE_BRIDGE_DIAGNOSIS_MAX_COUNT,
  WORKSPACE_BRIDGE_DIAGNOSIS_VERSION,
  WORKSPACE_BRIDGE_DIRECTIONS,
  WORKSPACE_BRIDGE_FAILURE_REASONS,
  WORKSPACE_BRIDGE_PHASES,
  WORKSPACE_BRIDGE_SECONDARY_ACTIONS,
  WorkspaceBridgeContextIncompleteError,
  type WorkspaceBridgeDiagnosis,
  workspaceBridgeDiagnosisOf,
} from "../bridge-diagnosis.ts";
import {
  MAX_BRIDGE_DIRECTORIES,
  MAX_BRIDGE_FILE_BYTES,
  MAX_BRIDGE_FILES,
  MAX_BRIDGE_TOTAL_BYTES,
  PULL_ENUMERATION_TIMEOUT_MS,
  PUSH_ENUMERATION_TIMEOUT_MS,
} from "../bridge-limits.ts";

const LIMITS = {
  maxFiles: 5000,
  maxBytes: 300 * 1024 * 1024,
  maxFileBytes: 50 * 1024 * 1024,
  enumerationTimeoutMs: 30_000,
};

/** Every string a stored record may contain. Anything else is a leak. */
function allowedStrings(diagnosis: WorkspaceBridgeDiagnosis): Set<string> {
  return new Set<string>([
    ...WORKSPACE_BRIDGE_DIRECTIONS,
    ...WORKSPACE_BRIDGE_PHASES,
    ...WORKSPACE_BRIDGE_FAILURE_REASONS,
    diagnosis.supportId,
  ]);
}

function collectStrings(value: unknown, found: string[] = []): string[] {
  if (typeof value === "string") found.push(value);
  else if (Array.isArray(value)) for (const entry of value) collectStrings(entry, found);
  else if (value && typeof value === "object") for (const entry of Object.values(value)) collectStrings(entry, found);
  return found;
}

describe("workspace bridge diagnosis taxonomy", () => {
  test("phase, reason, and secondary members stay closed and carry an unclassified fallback", () => {
    expect(WORKSPACE_BRIDGE_PHASES).toContain("unclassified");
    expect(WORKSPACE_BRIDGE_FAILURE_REASONS).toContain("unclassified");
    expect(new Set(WORKSPACE_BRIDGE_PHASES).size).toBe(WORKSPACE_BRIDGE_PHASES.length);
    expect(new Set(WORKSPACE_BRIDGE_FAILURE_REASONS).size).toBe(WORKSPACE_BRIDGE_FAILURE_REASONS.length);
    // A replay refusal is a safety action, never a primary bridge reason.
    expect(WORKSPACE_BRIDGE_SECONDARY_ACTIONS).toEqual(["provider_replay_refused"]);
    for (const action of WORKSPACE_BRIDGE_SECONDARY_ACTIONS) {
      expect(WORKSPACE_BRIDGE_FAILURE_REASONS as readonly string[]).not.toContain(action);
    }
  });

  test("a built record contains only closed enum members, bounded integers, and its opaque support id", () => {
    const diagnosis = buildWorkspaceBridgeDiagnosis({
      direction: "pull",
      phase: "sandbox_context_archive",
      reason: "sandbox_selection_incomplete",
      limits: LIMITS,
      selectedFiles: 12,
      selectedBytes: 4096,
      failedPaths: 3,
    });
    const permitted = allowedStrings(diagnosis);
    for (const value of collectStrings(diagnosis)) {
      expect(permitted.has(value)).toBe(true);
    }
    expect(diagnosis.version).toBe(WORKSPACE_BRIDGE_DIAGNOSIS_VERSION);
    expect(diagnosis.counts).toEqual({ selectedFiles: 12, selectedBytes: 4096, failedPaths: 3 });
    expect(diagnosis.limits).toEqual(LIMITS);
  });

  test("counts are clamped and non-finite input degrades to absent rather than throwing", () => {
    const diagnosis = buildWorkspaceBridgeDiagnosis({
      direction: "push",
      phase: "host_context_enumeration",
      reason: "host_path_unreadable",
      limits: LIMITS,
      selectedFiles: -4,
      selectedBytes: Number.POSITIVE_INFINITY,
      failedPaths: WORKSPACE_BRIDGE_DIAGNOSIS_MAX_COUNT * 10,
    });
    expect(diagnosis.counts.selectedFiles).toBe(0);
    expect(diagnosis.counts.selectedBytes).toBeNull();
    expect(diagnosis.counts.failedPaths).toBe(WORKSPACE_BRIDGE_DIAGNOSIS_MAX_COUNT);
  });

  test("an out-of-taxonomy phase or reason lands on unclassified instead of being stored verbatim", () => {
    const diagnosis = buildWorkspaceBridgeDiagnosis({
      direction: "pull",
      // A caller compiled against an older taxonomy must not smuggle a free string through.
      phase: "/Users/someone/private/project" as never,
      reason: "ENOENT: open '/etc/passwd'" as never,
      limits: LIMITS,
    });
    expect(diagnosis.phase).toBe("unclassified");
    expect(diagnosis.reason).toBe("unclassified");
    for (const value of collectStrings(diagnosis)) {
      expect(allowedStrings(diagnosis).has(value)).toBe(true);
    }
  });

  test("support ids are opaque and do not repeat", () => {
    const ids = new Set(Array.from({ length: 64 }, () => newBridgeDiagnosisSupportId()));
    expect(ids.size).toBe(64);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("WorkspaceBridgeContextIncompleteError", () => {
  test("keeps the generic code and message while carrying the classification", () => {
    const error = new WorkspaceBridgeContextIncompleteError("pull", {
      phase: "host_context_apply",
      reason: "host_apply_rollback_failed",
      limits: LIMITS,
      failedPaths: 1,
    });
    expect(error.code).toBe(WORKSPACE_BRIDGE_CONTEXT_INCOMPLETE_CODE);
    expect(error.message).toBe("active chat context pull is incomplete");
    expect(error.direction).toBe("pull");
    expect(error.diagnosis.phase).toBe("host_context_apply");
    expect(error.diagnosis.reason).toBe("host_apply_rollback_failed");
    expect(error.diagnosis.counts.failedPaths).toBe(1);
  });

  test("an unclassified throw site still produces a durable record", () => {
    const error = new WorkspaceBridgeContextIncompleteError("push");
    expect(error.diagnosis.direction).toBe("push");
    expect(error.diagnosis.phase).toBe("unclassified");
    expect(error.diagnosis.reason).toBe("unclassified");
    expect(error.diagnosis.supportId).toMatch(/^[0-9a-f]{16}$/);
  });

  test("workspaceBridgeDiagnosisOf reads only this error class", () => {
    const error = new WorkspaceBridgeContextIncompleteError("pull", {
      phase: "sandbox_context_archive",
      reason: "sandbox_selection_incomplete",
      limits: LIMITS,
    });
    expect(workspaceBridgeDiagnosisOf(error)?.reason).toBe("sandbox_selection_incomplete");
    expect(workspaceBridgeDiagnosisOf(new Error("boom"))).toBeNull();
    expect(workspaceBridgeDiagnosisOf(null)).toBeNull();
  });
});

describe("bridgeLimits", () => {
  test("pins the global project defaults at 512 MiB/file, 1 GiB total, and 100,000 files", () => {
    expect(MAX_BRIDGE_FILE_BYTES).toBe(512 * 1024 * 1024);
    expect(MAX_BRIDGE_TOTAL_BYTES).toBe(1024 * 1024 * 1024);
    expect(MAX_BRIDGE_FILES).toBe(100_000);
    expect(MAX_BRIDGE_DIRECTORIES).toBe(5000);
  });

  test("reports the caps the bridge enforces, not a restated copy", () => {
    expect(bridgeLimits("pull")).toEqual({
      maxFiles: MAX_BRIDGE_FILES,
      maxBytes: MAX_BRIDGE_TOTAL_BYTES,
      maxFileBytes: MAX_BRIDGE_FILE_BYTES,
      enumerationTimeoutMs: PULL_ENUMERATION_TIMEOUT_MS,
    });
  });

  test("reports each direction's own enumeration window", () => {
    // The pull window was raised on its own measurement; a push diagnosis must
    // keep stating the window a push was actually enforced against.
    expect(bridgeLimits("push").enumerationTimeoutMs).toBe(PUSH_ENUMERATION_TIMEOUT_MS);
    expect(PUSH_ENUMERATION_TIMEOUT_MS).toBe(120_000);
    expect(PULL_ENUMERATION_TIMEOUT_MS).toBe(300_000);
  });
});

describe("countContextFailures", () => {
  test("counts chat-context failures only, so a project failure cannot inflate a diagnosis", () => {
    const failedPaths = [
      { root: "project", path: "concept.fig", reason: "read_failed" },
      { root: "chat_context", path: "sessions/rollout.jsonl", reason: "transfer_failed" },
      { root: "chat_context", path: "sessions/state.json", reason: "transfer_failed" },
    ] as const;
    expect(countContextFailures(failedPaths)).toBe(2);
    expect(countContextFailures([])).toBe(0);
  });
});
