import { blockSealedHostsInBrowsers } from "@/browser/sealed-hosts.ts";
import type { PgPool } from "@/db/pool.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import { SealedPolicyUnavailableError, sealedRulesNeverSerialized } from "@/sandbox/backends/vercel-sealed-policy.ts";
import {
  DrainInProgressError,
  DriveBusyError,
  PROJECT_DRIVE_LEASE_REASONS,
  VmUnavailableError,
} from "@/sandbox/project-drive-access.ts";
import type { ProjectVmLeases } from "@/sandbox/project-vm-lease.ts";
import { projectIdFromProjectVmName } from "@/sandbox/project-vm-name.ts";
import { SEALED_AUTHORIZATION_HEADER } from "@/shared/keychain-sealed.ts";
import type { Logger } from "@/shared/logger.ts";
import { sandboxEgressAllowDomains } from "./sandbox-turn-policy.ts";
import {
  formatKeychainPrompt,
  resolveProjectSealedRules,
  type SealedKeychainRule,
  type TurnKeychain,
} from "./turn-keychain.ts";

/**
 * When a project VM's sealed keychain headers change: at every turn start on
 * the VM (before the agent runs), and right after a sealed key is deleted or
 * replaced. Both push the same project-wide set (`resolveProjectSealedRules`).
 */

type SealedPolicySandbox = Pick<SandboxHandle, "name" | "applySealedPolicy">;
type Log = Pick<Logger, "warn">;

const ruleKey = (rule: SealedKeychainRule) => `${rule.host}\n${rule.headerName}\n${rule.headerValue}`;

/** The value the firewall sends, without the `Bearer ` the authorization preset adds. */
function sealedValue(rule: SealedKeychainRule): string {
  const bearer = "Bearer ";
  return rule.headerName === SEALED_AUTHORIZATION_HEADER && rule.headerValue.startsWith(bearer)
    ? rule.headerValue.slice(bearer.length)
    : rule.headerValue;
}

/**
 * Push the project's sealed headers onto the turn's own project VM, a resumed
 * one included, and make the turn's keychain say what the VM really signs: a
 * sealed name whose header was not applied reads "unavailable on this
 * runtime". A failure that may leave a removed or rotated key active fails
 * the turn with the fixed `sealed policy unavailable`; one that can only have
 * withheld new keys lets the turn run without them. Elsewhere it does nothing.
 */
export async function applyTurnSealedPolicy(input: {
  pool: PgPool;
  projectId: string | null;
  sandbox: SealedPolicySandbox | null | undefined;
  publicEgress: boolean;
  keychain: TurnKeychain;
  log: Log;
}): Promise<void> {
  const { projectId, sandbox, keychain } = input;
  if (!projectId || !sandbox?.applySealedPolicy || !input.publicEgress) return;
  if (projectIdFromProjectVmName(sandbox.name) !== projectId) return;
  const rules = sealedRulesNeverSerialized(await resolveProjectSealedRules(input.pool, projectId, input.log));
  let applied: readonly SealedKeychainRule[] = rules;
  // Browsers on the VM must block a sealed host before the firewall starts signing requests to it;
  // one that could not be confirmed blocked fails the push like a failed push.
  if (rules.length > 0) {
    try {
      await blockSealedHostsInBrowsers(
        projectId,
        rules.map((rule) => rule.host),
      );
    } catch (error) {
      input.log.warn("sealed policy not pushed: a running browser may reach a sealed host", {
        project_id: projectId,
        error: String(error),
      });
      throw new SealedPolicyUnavailableError(true);
    }
  }
  try {
    await sandbox.applySealedPolicy(rules);
  } catch (error) {
    if (!(error instanceof SealedPolicyUnavailableError) || error.staleRulesMayRemain) {
      throw new SealedPolicyUnavailableError(true);
    }
    input.log.warn("sealed keys unavailable this turn", { project_id: projectId });
    applied = [];
  }
  // A host that reflects headers would show any key the VM signs with, not only this turn's.
  keychain.maskValues.push(...rules.map(sealedValue));
  keychain.chatMaskValues.push(...rules.map(sealedValue));
  const signed = new Set(applied.map(ruleKey));
  const unsignedHosts = new Set(keychain.sealedRules.filter((rule) => !signed.has(ruleKey(rule))).map((r) => r.host));
  if (unsignedHosts.size === 0) return;
  for (const name of keychain.names) {
    if (name.delivery === "sealed" && name.host && unsignedHosts.has(name.host)) {
      name.delivery = "sealed_unavailable";
      delete name.host;
    }
  }
  keychain.prompt = formatKeychainPrompt(projectId, keychain.names);
}

let revocation: { pool: PgPool; leases: Pick<ProjectVmLeases, "openNonTurn"> } | null = null;

/** Bound by the agent worker to its project VM leases; the keychain API runs in the same process. */
export function configureSealedPolicyRevocation(deps: typeof revocation): void {
  revocation = deps;
}

/** How long a revocation waits for a free non-turn slot before leaving it to the next turn start. */
const REVOCATION_SLOT_WAIT_MS = 5_000;

/**
 * Push the recomputed policy onto the project's VM now, if it is awake. A
 * sleeping, draining or busy VM is left alone: a woken VM starts with the plain
 * public policy and every turn start pushes the current set anyway.
 */
export async function revokeSealedNow(projectId: string, log: Log): Promise<void> {
  const deps = revocation;
  if (!deps || sandboxEgressAllowDomains().length > 0) return;
  let opened: Awaited<ReturnType<ProjectVmLeases["openNonTurn"]>>;
  try {
    opened = await deps.leases.openNonTurn({
      projectId,
      reason: PROJECT_DRIVE_LEASE_REASONS.KeychainPolicy,
      ifAwake: true,
      slotWaitSignal: AbortSignal.timeout(REVOCATION_SLOT_WAIT_MS),
    });
  } catch (error) {
    if (error instanceof VmUnavailableError || error instanceof DrainInProgressError) return;
    if (error instanceof DriveBusyError) {
      log.warn("sealed key change waits for the next turn start", { project_id: projectId });
      return;
    }
    throw error;
  }
  try {
    const rules = sealedRulesNeverSerialized(await resolveProjectSealedRules(deps.pool, projectId, log));
    await opened.handle.applySealedPolicy(rules);
  } finally {
    await opened.release();
  }
}

/**
 * After a sealed key at this scope was deleted, replaced or switched to
 * readable: a project key revokes on that project's VM (awaited), a team key on
 * every project of the team (in the background). Never throws.
 */
export async function revokeSealedForScope(
  pool: PgPool,
  scope: { scopeType: "project" | "team"; scopeId: string },
  log: Log,
): Promise<void> {
  const revokeQuietly = (projectId: string) =>
    revokeSealedNow(projectId, log).catch(() => {
      log.warn("sealed key change waits for the next turn start", { project_id: projectId });
    });
  if (scope.scopeType === "project") return revokeQuietly(scope.scopeId);
  void (async () => {
    const projects = await pool.query<{ id: string }>("SELECT id::text AS id FROM projects WHERE team_id = $1", [
      scope.scopeId,
    ]);
    for (const { id } of projects.rows) await revokeQuietly(id);
  })().catch(() => log.warn("sealed team key change waits for each project's next turn", { team_id: scope.scopeId }));
}
