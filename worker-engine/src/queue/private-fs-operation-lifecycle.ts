import { isPrivateFsOperationIndeterminateError } from "@/sandbox/backend.ts";

export interface PrivateFsOperationLifecycleInput {
  error: unknown;
}

export interface PrivateFsOperationLifecycleDecision {
  prohibitWorkspacePull: true;
  quarantineWorkspaceLease: true;
}

export interface PrivateFsOperationLifecycleReconciliation {
  workspaceBridgeLeaseQuarantineRequired: true;
  workspacePullProhibited: true;
}

/**
 * An unacknowledged private filesystem mutation makes the runtime unsafe to
 * pull, reuse, or snapshot. The worker owns the durable fence and teardown.
 */
export async function privateFsOperationLifecycleDecision(
  input: PrivateFsOperationLifecycleInput,
): Promise<PrivateFsOperationLifecycleDecision | null> {
  if (!isPrivateFsOperationIndeterminateError(input.error)) return null;
  return {
    prohibitWorkspacePull: true,
    quarantineWorkspaceLease: true,
  };
}

/** Apply the worker-owned workspace result before any pull or lease release. */
export async function reconcilePrivateFsOperationLifecycle(
  input: PrivateFsOperationLifecycleInput,
): Promise<PrivateFsOperationLifecycleReconciliation | null> {
  const decision = await privateFsOperationLifecycleDecision(input);
  if (!decision) return null;
  return {
    workspaceBridgeLeaseQuarantineRequired: true,
    workspacePullProhibited: true,
  };
}
