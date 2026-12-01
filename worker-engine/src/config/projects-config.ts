/**
 * Projects feature configuration — single module for projects-related env
 * reads so `process.env` access is centralised (autoplan-09 §7.1 principle).
 *
 * Deliberately small and read-once: `loadProjectsConfig()` memoises on first
 * call. Tests can override via `setProjectsConfigForTesting()` (kept private
 * to this module — callers import the memoised getter).
 *
 * AGENTS.md § Conditional gotchas note: `AGENT_BACKEND` / `FAST_MODE` were removed as
 * long-lived global toggle env vars. This module exposes CONFIG values
 * (storage root, size caps) — NOT feature flags. Feature flags live in
 * `teams.feature_flags` JSONB per-team.
 */

import { join } from "node:path";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";
import {
  getRequiredSpacesStorageConfigFromEnv,
  PROJECTS_STORAGE_DRIVER_ENV,
  type SpacesStorageConfig,
} from "@/shared/config.ts";

export const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const PROJECTS_STORAGE_DRIVER_LOCAL = "local";
export const PROJECTS_STORAGE_DRIVER_SPACES = "spaces";

export interface ProjectsConfig {
  /** 'local' today; 'spaces' in v1.5. */
  storageDriver: typeof PROJECTS_STORAGE_DRIVER_LOCAL | typeof PROJECTS_STORAGE_DRIVER_SPACES;
  /** Root directory for local disk driver (absolute path). */
  storageRoot: string;
  /** Spaces/S3 config. Present only when storageDriver is 'spaces'. */
  spaces: SpacesStorageConfig | null;
  /** Max upload size in bytes (per-file). */
  maxUploadBytes: number;
}

let cached: ProjectsConfig | null = null;

export function loadProjectsConfig(): ProjectsConfig {
  if (cached) return cached;
  const storageDriver = (process.env[PROJECTS_STORAGE_DRIVER_ENV] ?? PROJECTS_STORAGE_DRIVER_LOCAL) as
    | typeof PROJECTS_STORAGE_DRIVER_LOCAL
    | typeof PROJECTS_STORAGE_DRIVER_SPACES;
  if (storageDriver !== PROJECTS_STORAGE_DRIVER_LOCAL && storageDriver !== PROJECTS_STORAGE_DRIVER_SPACES) {
    throw new Error(`Invalid PROJECTS_STORAGE_DRIVER: ${storageDriver} (expected "local" or "spaces")`);
  }
  const spaces =
    storageDriver === PROJECTS_STORAGE_DRIVER_SPACES
      ? getRequiredSpacesStorageConfigFromEnv(process.env, `${PROJECTS_STORAGE_DRIVER_ENV}=spaces`)
      : null;

  const storageRoot = process.env.PROJECTS_STORAGE_ROOT ?? join(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, "projects");

  const maxUploadBytes =
    process.env.PROJECTS_MAX_UPLOAD_BYTES === undefined
      ? DEFAULT_MAX_UPLOAD_BYTES
      : Number.parseInt(process.env.PROJECTS_MAX_UPLOAD_BYTES, 10);
  if (!Number.isFinite(maxUploadBytes) || maxUploadBytes <= 0) {
    throw new Error(`Invalid PROJECTS_MAX_UPLOAD_BYTES: ${process.env.PROJECTS_MAX_UPLOAD_BYTES}`);
  }

  cached = {
    storageDriver,
    storageRoot,
    spaces,
    maxUploadBytes,
  };
  return cached;
}

/** Test helper — clears the memoised config so the next `loadProjectsConfig()` re-reads env. */
export function resetProjectsConfigForTesting(): void {
  cached = null;
}
