import { describe, expect, test } from "bun:test";
import { sha256 } from "../workspace-project-files-projection.ts";
import type { WorkspaceProjectRolloutAuthority } from "../workspace-project-rollout-dry-run.ts";
import {
  insertProjectWorkspaceRolloutManifest,
  manifestRowToPlanEntry,
  type ProjectWorkspaceRolloutManifestRow,
  reconstructManifestFingerprint,
  WORKSPACE_PROJECT_ROLLOUT_INSERT_BATCH_SIZE,
} from "../workspace-project-rollout-manifest.ts";
import { planWorkspaceProjectRollout } from "../workspace-project-rollout-plan.ts";
import type { WorkspaceRolloutDirectorySnapshot } from "../workspace-project-rollout-snapshot.ts";

const PROJECT_ID = "00000000-0000-4000-8000-000000000101";
const FOLDER_ID = "00000000-0000-4000-8000-000000000102";
const FILE_ID = "00000000-0000-4000-8000-000000000103";

/**
 * The durable manifest is only useful if reading it back reproduces the
 * exact `manifestFingerprint` the plan already committed at apply time
 * (`beginProjectWorkspaceRolloutApply` persists both from the same in-memory
 * plan, but rollback's durable fallback reconstructs the fingerprint from
 * separately-loaded DB rows, so this pins that round-trip on its own).
 */
describe("durable rollback manifest round-trips the exact manifestFingerprint", () => {
  test("persists large manifests in bounded ordered batches", async () => {
    const calls: unknown[][] = [];
    const entries = Array.from({ length: WORKSPACE_PROJECT_ROLLOUT_INSERT_BATCH_SIZE + 1 }, (_, ordinal) => ({
      ordinal,
      entryKind: "file" as const,
      sourceKind: "legacy_task" as const,
      sourceId: FILE_ID,
      sourceRelativePath: `source-${ordinal}`,
      destinationRelativePath: `destination-${ordinal}`,
      sha256: ordinal.toString(16).padStart(64, "0"),
      sizeBytes: ordinal,
      mode: 0o600,
    }));
    await insertProjectWorkspaceRolloutManifest(
      {
        query: async (_sql: string, params?: unknown[]) => {
          calls.push(params ?? []);
          return { rows: [] };
        },
      } as never,
      { projectId: PROJECT_ID, operationId: FOLDER_ID, entries },
    );
    expect(calls).toHaveLength(2);
    expect((calls[0]?.[2] as number[]).length).toBe(WORKSPACE_PROJECT_ROLLOUT_INSERT_BATCH_SIZE);
    expect(calls[1]?.[2]).toEqual([WORKSPACE_PROJECT_ROLLOUT_INSERT_BATCH_SIZE]);
  });

  test("DB row shape -> plan entries -> fingerprint matches the committed plan", () => {
    const plan = planWorkspaceProjectRollout({
      authority: {
        projectId: PROJECT_ID,
        workspaceModelEnabled: false,
        observedAt: "2026-08-02T00:00:00.000Z",
        tasks: [],
        inFlightSessions: [],
      } satisfies WorkspaceProjectRolloutAuthority,
      projectEntries: [
        {
          entryKind: "directory",
          sourceKind: "project_folder",
          sourceId: FOLDER_ID,
          sourceRelativePath: "Assets",
          destinationRelativePath: "Assets",
          mode: 0o700,
        },
        {
          entryKind: "file",
          sourceKind: "project_file",
          sourceId: FILE_ID,
          sourceRelativePath: "Assets/hero.png",
          destinationRelativePath: "Assets/hero.png",
          source: { kind: "stored", storagePath: "files/hero" },
          sha256: sha256("hero-bytes"),
          sizeBytes: 11,
          mode: 0o600,
        },
      ],
      legacySources: [],
      target: emptySnapshot(),
    });
    expect(plan.status).toBe("ready");
    expect(plan.entries).toHaveLength(2);

    // Simulate exactly what `loadProjectWorkspaceRolloutManifest` returns:
    // real DB rows, `size_bytes` as the string pg's bigint driver hands back.
    const rows: ProjectWorkspaceRolloutManifestRow[] = plan.entries.map((entry) => ({
      ordinal: entry.ordinal,
      entry_kind: entry.entryKind,
      source_kind: entry.sourceKind,
      source_id: entry.sourceId,
      source_relative_path: entry.sourceRelativePath,
      destination_relative_path: entry.destinationRelativePath,
      byte_sha256: entry.sha256,
      size_bytes: String(entry.sizeBytes),
      mode_bits: entry.mode,
    }));

    const reconstructed = rows.map(manifestRowToPlanEntry);
    expect(reconstructed).toEqual(plan.entries);
    expect(reconstructManifestFingerprint(reconstructed)).toBe(plan.manifestFingerprint);
  });

  test("an empty plan's manifest fingerprint round-trips from zero rows", () => {
    const plan = planWorkspaceProjectRollout({
      authority: {
        projectId: PROJECT_ID,
        workspaceModelEnabled: false,
        observedAt: "2026-08-02T00:00:00.000Z",
        tasks: [],
        inFlightSessions: [],
      } satisfies WorkspaceProjectRolloutAuthority,
      projectEntries: [],
      legacySources: [],
      target: emptySnapshot(),
    });
    expect(plan.entries).toHaveLength(0);
    expect(reconstructManifestFingerprint([])).toBe(plan.manifestFingerprint);
  });
});

function emptySnapshot(): WorkspaceRolloutDirectorySnapshot {
  return { exists: false, entries: [], totalBytes: 0, fingerprint: sha256(JSON.stringify([])) };
}
