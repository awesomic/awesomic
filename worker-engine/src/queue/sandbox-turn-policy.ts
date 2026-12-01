import { findGeneratedFolders } from "@/agent/project-ignore-hint.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import type { WorkspaceBridgeResult } from "@/sandbox/file-bridge.ts";
import {
  diagnoseWorkspaceRestore,
  PersistentWorkspaceRestoreIncompleteError,
  suggestsProjectIgnore,
} from "./workspace-restore-diagnosis.ts";

/**
 * Public internet egress is the product default for Vercel sandboxes. An empty
 * list selects `buildVercelPublicEgressNetworkPolicy()` (domain `*` plus the
 * shared IMDS/loopback/RFC1918 subnet denies) so curl, fetch, CDNs, and direct
 * Playwright work without opening private/metadata ranges.
 *
 * The broker URL remains independently validated where host-broker credentials
 * are issued; it must not become a sandbox egress allowlist.
 */
export function sandboxEgressAllowDomains(_proxyPublicBaseUrl?: string | null): string[] {
  return [];
}

/**
 * Decide whether a pre-acquire quota check blocks provisioning a sandbox, and
 * with what user-facing reason. Returns null when the turn may proceed (quota
 * allowed, or no quota check available).
 */
export function sandboxQuotaBlock(quota: { allowed: boolean; blockReason?: string } | null): string | null {
  if (!quota || quota.allowed) return null;
  return `Billing quota exhausted - sandbox turn blocked before provisioning${quota.blockReason ? ` (${quota.blockReason})` : ""}.`;
}

/**
 * Complete a replacement sandbox's durable restore handshake after the worker
 * has pushed the canonical project tree and exact chat-context tree. A runtime
 * that requires restore must never reach provider execution on partial or
 * unverifiable bridge state.
 *
 * The incomplete case throws a TYPED error carrying the bridge's own diagnosis.
 * It still fails the turn — the safety contract is unchanged — but a failure
 * caused by a stable property of the host tree can now be settled on the first
 * delivery and explained to the designer instead of repeating three identical
 * sandbox lifecycles behind a generic message. A count-cap failure also names
 * the generated folders `projectDir` really has as `ignore` entries to add.
 */
export async function completeRequiredWorkspaceRestore(
  sandbox: SandboxHandle,
  pushed: WorkspaceBridgeResult | null,
  projectDir: string,
): Promise<boolean> {
  if (sandbox.workspaceRestoreRequired !== true) return false;
  if (!pushed || pushed.completion !== "completed" || pushed.failedPaths.length > 0) {
    const generatedFolders = suggestsProjectIgnore(pushed) ? await findGeneratedFolders(projectDir) : [];
    throw new PersistentWorkspaceRestoreIncompleteError(diagnoseWorkspaceRestore(pushed, generatedFolders));
  }
  if (!sandbox.markWorkspaceRestoreComplete) {
    throw new Error("Persistent sandbox workspace restore completion marker is unavailable");
  }
  await sandbox.markWorkspaceRestoreComplete();
  if (sandbox.workspaceRestoreState !== "complete") {
    throw new Error("Persistent sandbox workspace restore completion marker was not persisted");
  }
  return true;
}
