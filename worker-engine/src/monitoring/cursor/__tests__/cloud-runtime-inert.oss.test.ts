import { describe, expect, test } from "bun:test";
import { cursorFakeBrokerEnabled } from "../../../agent/provider-auth/cursor-fake-broker.ts";
import { CursorProvider } from "../../../agent/providers/cursor/adapter.ts";
import { resolveNativeTaskMcpRequirements } from "../../../agent/providers/cursor/native-task-context.ts";
import {
  isConsistentQueuedExecutionRoute,
  isCursorExecutionRouteReason,
  resolveCursorFirstExecutionRoute,
} from "../../../agent/providers/cursor/routing.ts";
import { createCursorJwtAgentIntegration } from "../../../queue/cursor-jwt-agent-integration.ts";
import { providerSessionCoreFromOptions, resolveThinTurnRouting } from "../../../queue/thin-turn-routing.ts";
import { createRuntimeServerStore } from "../../../runtime/runtime-server-store.ts";
import { createProjectVmDriveAccess } from "../../../sandbox/project-vm-drive-access.ts";
import { createProjectVmLeases } from "../../../sandbox/project-vm-lease.ts";
import { runProjectVmReapPass } from "../../../sandbox/project-vm-reaper.ts";
import { createSandboxWarmLeaseManager } from "../../../sandbox/warm-lease.ts";
import { assertCursorTurnAllowed } from "../cap.ts";
import { isTurnIsolated } from "../health.ts";
import { buildCursorLedgerSummarySql } from "../ledger-usage.ts";

// Public edition only: the hand inert overrides that core calls on every boot or turn (plan § Code
// transfer item 4) answer like the private code does with Vercel, DigitalOcean and Cursor off.

describe("cloud-runtime inert overrides", () => {
  test("a turn keeps its native route with the private resolver's reason order", async () => {
    const base = {
      requestedProvider: "codex" as const,
      requestedModel: undefined,
      defaultModelForProvider: () => "gpt-x",
    };
    expect(await resolveCursorFirstExecutionRoute(base)).toEqual({
      requestedProvider: "codex",
      requestedModel: "gpt-x",
      effectiveProvider: "codex",
      effectiveModel: "gpt-x",
      reason: "cursor_unavailable",
    });
    expect((await resolveCursorFirstExecutionRoute({ ...base, bindingLocked: true })).reason).toBe("explicit_binding");
    expect((await resolveCursorFirstExecutionRoute({ ...base, requiresNativeMediaTools: true })).reason).toBe(
      "native_media",
    );
    expect(isCursorExecutionRouteReason("cursor_unavailable")).toBe(true);
    expect(isCursorExecutionRouteReason("made_up")).toBe(false);
    const route = {
      requestedProvider: "claude",
      requestedModel: "m",
      effectiveProvider: "claude",
      effectiveModel: "m",
    } as const;
    expect(isConsistentQueuedExecutionRoute({ ...route, reason: "explicit_binding" })).toBe(true);
    expect(isConsistentQueuedExecutionRoute({ ...route, reason: "cursor" })).toBe(false);
    expect(resolveNativeTaskMcpRequirements({ attachments: [{ type: "image" }] }, []).requiresNativeMediaTools).toBe(
      true,
    );
    expect(resolveNativeTaskMcpRequirements({ attachments: [] }, [])).toEqual({ requiresNativeMediaTools: false });
  });

  test("boot-time Cursor, thin-core and isolation answers are the switched-off ones", async () => {
    expect(() => new CursorProvider()).not.toThrow();
    expect(() => new CursorProvider().run({} as never)).toThrow("AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE");
    expect(cursorFakeBrokerEnabled({ SOMIC_CURSOR_FAKE_BROKER: "true" })).toBe(false);
    expect(createCursorJwtAgentIntegration({ provider: "claude", onLeaseFailure() {} })).toBeNull();
    expect(resolveThinTurnRouting({ providerSessionId: "s1" })).toEqual({
      effectiveCore: "classic",
      providerSessionId: "s1",
    });
    expect(providerSessionCoreFromOptions({ studio_provider_session_core: "thin" })).toBe("thin");
    expect(await isTurnIsolated(null, { projectId: "p", useVercelSandbox: false })).toBe(false);
    await expect(assertCursorTurnAllowed(null)).rejects.toThrow("provider is not available");
    expect(buildCursorLedgerSummarySql({})).toBeNull();
  });

  test("runtime servers, project VMs and warm leases read as empty on this machine", async () => {
    const store = createRuntimeServerStore();
    expect(await store.getActiveProjectAttachmentWithServer("p")).toBeNull();
    expect(await store.listServersByTeam("t")).toEqual([]);
    expect(await store.withDevServerOperationLock("p", async () => 7)).toEqual({ outcome: "completed", value: 7 });
    await expect(store.createQuotedServer({})).rejects.toThrow("not in the open-source edition");
    const leases = createProjectVmLeases({
      lockPool: { connect: async () => ({}) },
      db: { query: async () => ({ rows: [] }) },
    });
    expect(await leases.rearmRunning()).toBe(0);
    expect(leases.hasAttachedTurn("p")).toBe(false);
    await leases.shutdown();
    const access = createProjectVmDriveAccess({ leases, db: { query: async () => ({ rows: [] }) } });
    expect(() => access.read("p")).toThrow("not in the open-source edition");
    expect((await runProjectVmReapPass({}, Date.now())).reaped).toBe(0);
    const warm = createSandboxWarmLeaseManager();
    await warm.shutdown();
    await expect(warm.quarantine({})).rejects.toThrow("not in the open-source edition");
  });
});
