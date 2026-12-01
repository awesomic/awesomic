import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentDevServerStatus } from "../../api/agent-dev-server";
import * as devServerModule from "../../api/agent-dev-server";
import { resolveAppRuntimeRouteMode } from "../../lib/app-runtime-access";

const getAgentDevServerStatus = mock(async (_sessionId: string): Promise<AgentDevServerStatus> => {
  throw new Error("getAgentDevServerStatus not mocked for this call");
});
const realDevServerModule = { ...devServerModule };
mock.module("../../api/agent-dev-server", () => ({ ...realDevServerModule, getAgentDevServerStatus }));
mock.module("../../components/agent-runtime/SessionDevServerPanel", () => ({
  SessionDevServerPanel: ({
    sessionId,
    onStatusChange,
    onStatusUnavailable,
  }: {
    sessionId: string;
    onStatusChange?: (status: AgentDevServerStatus) => void;
    onStatusUnavailable?: () => void;
  }) => (
    <section aria-label="App runtime">
      <button type="button">Start</button>
      <button type="button" onClick={() => onStatusChange?.(status(sessionId, null, "stopped"))}>
        Stop
      </button>
      <button type="button" onClick={onStatusUnavailable}>
        Status error
      </button>
    </section>
  ),
}));

const { useAppRuntimeRouteAccess } = await import("../use-app-runtime-route-access");
const { AppRuntimeRoutePanel } = await import("../../components/agent-runtime/app-runtime-route-panel");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;

function status(
  sessionId: string,
  startedAt: string | null,
  state: AgentDevServerStatus["state"] = "stopped",
): AgentDevServerStatus {
  return { sessionId, startedAt, state } as AgentDevServerStatus;
}

function Probe({
  sessionId,
  sessionDiscoveryResolved = true,
  enabled = false,
}: {
  sessionId: string | null;
  sessionDiscoveryResolved?: boolean;
  enabled?: boolean;
}) {
  const access = useAppRuntimeRouteAccess({
    mode: "app",
    enabled,
    sessionId,
    sessionDiscoveryResolved,
  });
  return (
    <div data-mode={resolveAppRuntimeRouteMode("app", enabled, access.hasExistingRuntime)}>
      <AppRuntimeRoutePanel
        mode="app"
        enabled={enabled}
        hasExistingRuntime={access.hasExistingRuntime}
        sessionId={sessionId}
        onStatusChange={access.observeStatus}
        onStatusUnavailable={access.revokeAccess}
      />
    </div>
  );
}

async function render(sessionId: string | null, sessionDiscoveryResolved = true, enabled = false): Promise<void> {
  await act(async () => {
    root?.render(<Probe sessionId={sessionId} sessionDiscoveryResolved={sessionDiscoveryResolved} enabled={enabled} />);
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  getAgentDevServerStatus.mockReset();
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document: dom.document,
    window: dom.window,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
  });
  container = dom.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container = null;
});

describe("useAppRuntimeRouteAccess", () => {
  test("a pending exact-session check mounts neither panel nor Start", async () => {
    getAgentDevServerStatus.mockImplementation(() => new Promise(() => undefined));

    await render("session-still-checking");

    expect(container?.textContent).not.toContain("Start");
    expect(container?.querySelector("[aria-label='App runtime']")).toBeNull();
  });

  test("flag-off direct URL with no turn-started app mounts neither panel nor Start", async () => {
    getAgentDevServerStatus.mockResolvedValue(status("session-without-app", null));

    await render("session-without-app");

    expect(getAgentDevServerStatus).toHaveBeenCalledWith("session-without-app");
    expect(container?.textContent).not.toContain("Start");
    expect(container?.querySelector("[aria-label='App runtime']")).toBeNull();
  });

  test("flag-off exact session with a turn-started app keeps its lifecycle controls", async () => {
    getAgentDevServerStatus.mockResolvedValue(
      status("session-with-existing-app", "2026-08-12T00:00:00.000Z", "running"),
    );

    await render("session-with-existing-app");

    expect(getAgentDevServerStatus).toHaveBeenCalledWith("session-with-existing-app");
    expect(container?.querySelector("[aria-label='App runtime']")?.textContent).toContain("Start");
  });

  test("status failure fails closed", async () => {
    getAgentDevServerStatus.mockRejectedValue(new Error("control plane unavailable"));

    await render("session-with-status-error");

    expect(container?.textContent).not.toContain("Start");
  });

  test("cold direct load waits for session discovery before checking and preserving the running app", async () => {
    getAgentDevServerStatus.mockResolvedValue(status("session-discovered", "2026-08-12T00:00:00.000Z", "running"));

    await render(null, false);
    expect(container?.firstElementChild?.getAttribute("data-mode")).toBe("app");
    expect(getAgentDevServerStatus).not.toHaveBeenCalled();

    await render("session-discovered", true);
    expect(getAgentDevServerStatus).toHaveBeenCalledWith("session-discovered");
    expect(container?.firstElementChild?.getAttribute("data-mode")).toBe("app");
    expect(container?.textContent).toContain("Start");
  });

  test("an observed Stop revokes hidden-route admission and unmounts Start controls", async () => {
    getAgentDevServerStatus.mockResolvedValue(status("session-running", "2026-08-12T00:00:00.000Z", "running"));
    await render("session-running");

    const stop = Array.from(container?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent === "Stop",
    );
    if (!stop) throw new Error("missing Stop button");
    await act(async () => stop.click());

    expect(container?.firstElementChild?.getAttribute("data-mode")).toBe("chat");
    expect(container?.querySelector("[aria-label='App runtime']")).toBeNull();
    expect(container?.textContent).not.toContain("Start");
  });

  test("a current-session status transport error revokes hidden-route admission", async () => {
    getAgentDevServerStatus.mockResolvedValue(
      status("session-error-after-admission", "2026-08-12T00:00:00.000Z", "running"),
    );
    await render("session-error-after-admission");

    const fail = Array.from(container?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent === "Status error",
    );
    if (!fail) throw new Error("missing Status error button");
    await act(async () => fail.click());

    expect(container?.firstElementChild?.getAttribute("data-mode")).toBe("chat");
    expect(container?.textContent).not.toContain("Start");
  });

  test("status errors do not unmount the rollout-enabled panel", async () => {
    await render("session-enabled", true, true);
    const fail = Array.from(container?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent === "Status error",
    );
    if (!fail) throw new Error("missing Status error button");
    await act(async () => fail.click());

    expect(container?.firstElementChild?.getAttribute("data-mode")).toBe("app");
    expect(container?.textContent).toContain("Start");
  });

  test("a stale started receipt cannot admit a newly selected session", async () => {
    const oldStatus = Promise.withResolvers<AgentDevServerStatus>();
    getAgentDevServerStatus.mockImplementation((sessionId) =>
      sessionId === "old-session" ? oldStatus.promise : Promise.resolve(status("new-session", null)),
    );

    await render("old-session");
    await render("new-session");
    oldStatus.resolve(status("old-session", "2026-08-12T00:00:00.000Z", "running"));
    await flush();

    expect(getAgentDevServerStatus).toHaveBeenCalledWith("new-session");
    expect(container?.textContent).not.toContain("Start");
  });
});
