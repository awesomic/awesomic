import { describe, expect, test } from "bun:test";

const main = await Bun.file(new URL("../../main.ts", import.meta.url)).text();
const worker = await Bun.file(new URL("../agent-worker.ts", import.meta.url)).text();
const server = await Bun.file(new URL("../../api/server.ts", import.meta.url)).text();
const serverListen = await Bun.file(new URL("../../api/server-listen.ts", import.meta.url)).text();

describe("Cursor issuer production wiring", () => {
  test("awaits startup reconciliation before proxy readiness and agent admission", () => {
    const reconcile = main.indexOf("await cursorIssuerReconciler.reconcileStartup()");
    const ready = main.indexOf("cursorIssuerLifecycleReady = true", reconcile);
    const admission = main.indexOf("agentTurnStartupAdmission.startWhenReady()", ready);
    expect(main).toContain("cursorIssuerLifecycleStore: cursorIssuerProxyAuthority");
    expect(main).toContain("cursorIssuerLifecycleStore,");
    expect(main).not.toContain("startProviderAuthSafetyBeforeAgentWorker");
    expect(reconcile).toBeGreaterThan(-1);
    expect(ready).toBeGreaterThan(reconcile);
    expect(admission).toBeGreaterThan(ready);
  });

  test("closes Cursor authority before runtime quarantine and release handling", () => {
    const close = worker.indexOf("await cursorTurnLifecycle?.close()");
    const providerFinalize = worker.indexOf("deps.providerAuthRuntime && activeProviderAuthTurn", close);
    const workspaceQuarantine = worker.indexOf("workspace bridge sandbox quarantine failed", close);
    expect(close).toBeGreaterThan(-1);
    expect(providerFinalize).toBeGreaterThan(close);
    expect(workspaceQuarantine).toBeGreaterThan(close);
  });

  test("routes the server through the extracted Cursor proxy dependency factory", () => {
    expect(server).toContain("const cursorProxyDeps = createCursorProxyDeps({");
    expect(server).toContain("issuerLifecycleStore: deps.cursorIssuerLifecycleStore");
    expect(server).toContain("admitSandboxLlmRequest: admitVercelSandboxLlmRequest");
    // The request dispatch lives in the extracted listener; server.ts hands it the deps.
    expect(server).toContain("    cursorProxyDeps,\n");
    expect(serverListen).toContain("return handleCursorProxy(req, deps.cursorProxyDeps)");
    expect(server).toContain("closeCursorJwtIssuer: cursorProxyDeps.closeIssuer");
    expect(server).not.toContain("createCursorIssuerLifecycleStore(deps.pool)");
  });
});
