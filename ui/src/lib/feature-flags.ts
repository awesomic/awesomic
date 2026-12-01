/**
 * Feature-flag reader for non-global rollout flags (AGENTS.md § Conditional gotchas JSONB guard).
 *
 * Server sends `team.feature_flags` as JSONB, which can arrive at the UI as
 * either a pre-parsed object (ideal) OR a string (legacy fallback for paths
 * that missed the `snakeToCamel` wire). Both are handled.
 *
 * Frontend usage:
 *   if (isFeatureEnabled(team, "projects")) show <ProjectsUI/>;
 */

export interface FeatureFlagTeam {
  feature_flags?: unknown;
  featureFlags?: unknown; // camelCase variant after api/case.ts conversion
}

function parseFlags(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === "object") return raw as Record<string, unknown>;
  return {};
}

export function isFeatureEnabled(team: FeatureFlagTeam | null | undefined, flag: string): boolean {
  if (!team) return false;
  const raw = team.feature_flags ?? team.featureFlags;
  const flags = parseFlags(raw);
  const v = flags[flag];
  return v === true || v === "true";
}
// The React hook `useProjectsEnabled` lives in `./use-projects-enabled.ts`
// so that pure `feature-flags` tests don't transitively import the auth
// store (which touches `localStorage` at module load). AGENTS.md § Conditional gotchas.
