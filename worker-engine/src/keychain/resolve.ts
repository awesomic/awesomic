import { type KeychainNameProblem, keychainNameProblem } from "@/shared/keychain-name.ts";

/** Precedence order: a project entry beats a personal one, which beats the team's. */
export const KEYCHAIN_SCOPE_TYPES = ["project", "user", "team"] as const;
export type KeychainScopeType = (typeof KEYCHAIN_SCOPE_TYPES)[number];

export function isKeychainScopeType(value: unknown): value is KeychainScopeType {
  return typeof value === "string" && (KEYCHAIN_SCOPE_TYPES as readonly string[]).includes(value);
}

/** The fields resolution reads; repository rows carry more. */
export interface KeychainResolvableRow {
  scope_type: string;
  scope_id: string;
  team_id: string;
  name: string;
  sealed: boolean;
}

/** Who a turn runs for. `userId` is null for turns no person sent (scheduled, webhook). */
export interface KeychainTurnScope {
  projectId: string;
  userId: string | null;
  /** The project's team. */
  teamId: string;
}

export interface EffectiveKeychainEntry<T> {
  name: string;
  entry: T;
  /** Lower-precedence scopes that also set this name and are not used, in precedence order. */
  shadowed: KeychainScopeType[];
}

export interface ResolvedKeychain<T> {
  effective: EffectiveKeychainEntry<T>[];
  /**
   * Stored names the policy no longer admits and no admitted row supplies;
   * `engine_reserved_name` means the engine's own value wins.
   */
  dropped: Array<{ name: string; reason: KeychainNameProblem }>;
}

function appliesToTurn(row: KeychainResolvableRow, scope: KeychainTurnScope): boolean {
  switch (row.scope_type) {
    case "project":
      return row.scope_id === scope.projectId;
    case "user":
      // Personal keys follow their owner only into their own team's projects, and
      // are never sealed: the project VM is shared by every chat in the project.
      return scope.userId !== null && row.scope_id === scope.userId && row.team_id === scope.teamId && !row.sealed;
    case "team":
      return row.scope_id === scope.teamId;
    default:
      // A scope this module does not know fails closed.
      return false;
  }
}

/** Pick one entry per name, Project > User > Team, for the rows a turn may use. */
export function resolveEffectiveEntries<T extends KeychainResolvableRow>(
  rows: readonly T[],
  scope: KeychainTurnScope,
): ResolvedKeychain<T> {
  const byName = new Map<string, T[]>();
  const dropped = new Map<string, KeychainNameProblem>();
  for (const row of rows) {
    if (!appliesToTurn(row, scope)) continue;
    // `appliesToTurn` admitted only known scopes; a shared row needs the credential suffix.
    const problem = keychainNameProblem(row.name, row.scope_type as KeychainScopeType);
    if (problem) {
      dropped.set(row.name, problem);
      continue;
    }
    byName.set(row.name, [...(byName.get(row.name) ?? []), row]);
  }

  const rank = (row: T) => KEYCHAIN_SCOPE_TYPES.indexOf(row.scope_type as KeychainScopeType);
  const effective = [...byName.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, candidates]) => {
      const [winner, ...rest] = [...candidates].sort((a, b) => rank(a) - rank(b));
      return { name, entry: winner as T, shadowed: rest.map((row) => row.scope_type as KeychainScopeType) };
    });
  return {
    effective,
    dropped: [...dropped.entries()]
      .filter(([name]) => !byName.has(name))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, reason]) => ({ name, reason })),
  };
}
