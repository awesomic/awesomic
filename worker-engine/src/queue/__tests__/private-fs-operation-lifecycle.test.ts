import { describe, expect, test } from "bun:test";
import { PrivateFsOperationIndeterminateError } from "@/sandbox/backend.ts";
import {
  privateFsOperationLifecycleDecision,
  reconcilePrivateFsOperationLifecycle,
} from "../private-fs-operation-lifecycle.ts";

describe("privateFsOperationLifecycleDecision", () => {
  test("does nothing for ordinary failures", async () => {
    expect(
      await privateFsOperationLifecycleDecision({
        error: new Error("ordinary failure"),
      }),
    ).toBeNull();
  });

  test("protects project sync and Vercel lease reuse without creating provider cleanup state", async () => {
    expect(
      await privateFsOperationLifecycleDecision({
        error: new PrivateFsOperationIndeterminateError(),
      }),
    ).toEqual({
      prohibitWorkspacePull: true,
      quarantineWorkspaceLease: true,
    });
  });

  test("reconciles only workspace safety without cleanup quarantine or lock retention", async () => {
    const lifecycle = await reconcilePrivateFsOperationLifecycle({
      error: new PrivateFsOperationIndeterminateError(),
    });
    expect(lifecycle).toEqual({
      workspaceBridgeLeaseQuarantineRequired: true,
      workspacePullProhibited: true,
    });
  });
});
