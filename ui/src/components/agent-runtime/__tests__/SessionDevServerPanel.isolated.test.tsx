import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentDevServerStatus } from "@/api/agent-dev-server";
import { ApiError } from "@/api/client";
import { devServerRestartRequired, runtimeLogLineKey } from "../../../lib/agent-dev-server-display";

const getAgentDevServerStatus = mock<(...args: [string]) => Promise<AgentDevServerStatus>>();
const startAgentDevServer =
  mock<
    (...args: [string]) => Promise<{ devServer: AgentDevServerStatus; startFailed: boolean; error: string | null }>
  >();
const stopAgentDevServer = mock<(...args: [string]) => Promise<AgentDevServerStatus>>();
const updateAgentDevServerConfig =
  mock<(...args: [string, Record<string, unknown>]) => Promise<AgentDevServerStatus>>();
const toastError = mock<(...args: unknown[]) => void>();
const toastSuccess = mock<(...args: unknown[]) => void>();
let liveStatusRevision = 0;

mock.module("@/api/agent-dev-server", () => ({
  getAgentDevServerStatus,
  startAgentDevServer,
  stopAgentDevServer,
  updateAgentDevServerConfig,
}));
mock.module("@/providers/AgentSessionProvider", () => ({
  useAgentSession: () => ({ liveStatusRevision }),
}));
mock.module("@/components/ui", () => ({
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  Button: ({
    children,
    asChild,
    variant: _variant,
    size: _size,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & {
    asChild?: boolean;
    variant?: string;
    size?: string;
  }) => (asChild ? children : <button {...props}>{children}</button>),
  Input: (props: InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  Skeleton: () => <div />,
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
mock.module("@/lib/dev-server-preview-url", () => ({
  getDefaultDevServerPreviewUrl: (url: string) => url,
  PREVIEW_IFRAME_SANDBOX: "allow-scripts",
  resolveDevServerPreviewUrl: (url: string) => ({ url, error: null }),
}));
mock.module("sonner", () => ({ toast: { error: toastError, success: toastSuccess } }));

const { SessionDevServerPanel } = await import("../SessionDevServerPanel");

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.defineProperty(window, "location", { value: { hostname: "studio.test" }, configurable: true });
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  container = document.getElementById("root") as HTMLElement;
  root = createRoot(container);
  liveStatusRevision = 0;
  getAgentDevServerStatus.mockReset();
  startAgentDevServer.mockReset();
  stopAgentDevServer.mockReset();
  updateAgentDevServerConfig.mockReset();
  toastError.mockReset();
  toastSuccess.mockReset();
});

afterEach(async () => {
  await act(async () => root.unmount());
});

function runtimeStatus(sessionId: string, state: AgentDevServerStatus["state"], port: number): AgentDevServerStatus {
  const url = `http://127.0.0.1:${port}/`;
  return {
    sessionId,
    state,
    config: {
      installCommand: null,
      setupCommands: [],
      devCommand: `bun run dev -- --port ${port}`,
      services: [],
      verifyCommands: [],
      port,
      host: "127.0.0.1",
      healthPath: "/",
      previewPath: "/",
      url,
    },
    command: `bun run dev -- --port ${port}`,
    installCommand: null,
    devServerProcessId: state === "running" ? `cmd-${port}` : null,
    phaseResults: [],
    cwdPath: `/tmp/${sessionId}`,
    url,
    publicUrl: undefined,
    publicState: undefined,
    startedAt: null,
    exitedAt: null,
    exitCode: null,
    signalCode: null,
    logs: [],
  };
}

async function render(
  sessionId: string,
  onStatusChange?: (status: AgentDevServerStatus) => void,
  onStatusUnavailable?: () => void,
): Promise<void> {
  await act(async () =>
    root.render(
      <SessionDevServerPanel
        sessionId={sessionId}
        {...(onStatusChange === undefined ? {} : { onStatusChange })}
        {...(onStatusUnavailable === undefined ? {} : { onStatusUnavailable })}
      />,
    ),
  );
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function ariaButton(label: string): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>(`button[aria-label='${label}']`);
  if (!found) throw new Error(`missing ${label} button`);
  return found;
}

async function saveCommand(label: "run command" | "install command"): Promise<void> {
  await act(async () => ariaButton(`Edit ${label}`).click());
  const inputLabel = label === "run command" ? "Run command" : "Install command";
  const input = container.querySelector<HTMLInputElement>(`input[aria-label='${inputLabel}']`);
  if (!input) throw new Error(`missing ${inputLabel} input`);
  const form = input.closest("form");
  if (!form) throw new Error(`missing ${inputLabel} form`);
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

async function renderRevokingPanel(sessionId: string): Promise<void> {
  function Probe() {
    const [admitted, setAdmitted] = useState(true);
    if (!admitted) return null;
    return (
      <SessionDevServerPanel
        sessionId={sessionId}
        onStatusChange={(status) => {
          if (status.state !== "running") setAdmitted(false);
        }}
        onStatusUnavailable={() => setAdmitted(false)}
      />
    );
  }
  await act(async () => root.render(<Probe />));
}

async function renderReentryProbe(sessionId: string): Promise<void> {
  function Probe() {
    const [admitted, setAdmitted] = useState(true);
    return (
      <>
        <span data-runtime-admitted={admitted ? "yes" : "no"} />
        {admitted ? (
          <SessionDevServerPanel
            sessionId={sessionId}
            onStatusChange={(status) => setAdmitted(status.state === "running")}
            onStatusUnavailable={() => setAdmitted(false)}
          />
        ) : null}
      </>
    );
  }
  await act(async () => root.render(<Probe />));
}

function runtimeAdmission(): string | null {
  return container.querySelector("[data-runtime-admitted]")?.getAttribute("data-runtime-admitted") ?? null;
}

function button(label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll("button")).find((candidate) =>
    candidate.textContent?.includes(label),
  );
  if (!(found instanceof HTMLButtonElement)) throw new Error(`missing ${label} button`);
  return found;
}

describe("SessionDevServerPanel", () => {

  test("preserves an established non-Vercel public link without disposable controls", async () => {
    const status = runtimeStatus("session-a", "running", 3000);
    status.publicUrl = "https://demo.studio.example.test/";
    status.publicState = "unallocated";
    getAgentDevServerStatus.mockResolvedValueOnce(status);

    await render("session-a");
    await flush();

    expect(container.querySelector(`a[href='${status.publicUrl}']`)).not.toBeNull();
    expect(container.textContent).not.toContain("Copy");
    expect(container.textContent).not.toContain("Public while running.");
  });

  test("does not expose a raw Vercel route from a mixed old worker", async () => {
    const status = runtimeStatus("session-a", "running", 3000);
    status.url = "https://5123-sandbox-id.vercel.run/";
    status.config.url = status.url;
    status.publicUrl = status.url;
    getAgentDevServerStatus.mockResolvedValueOnce(status);

    await render("session-a");
    await flush();

    expect(container.textContent).not.toContain("Open");
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.innerHTML).not.toContain("vercel.run");
  });

  test.each([
    ["run command", "stopped"],
    ["install command", "exited"],
  ] as const)("a %s %s response revokes the hidden panel without exposing Start", async (editor, state) => {
    const running = runtimeStatus("session-a", "running", 3000);
    running.config.installCommand = "bun install";
    running.installCommand = "bun install";
    getAgentDevServerStatus.mockResolvedValueOnce(running);
    updateAgentDevServerConfig.mockResolvedValueOnce(runtimeStatus("session-a", state, 3000));

    await renderRevokingPanel("session-a");
    await flush();
    await saveCommand(editor);

    expect(container.innerHTML).toBe("");
    expect(Array.from(container.querySelectorAll("button")).some((button) => button.textContent === "Start")).toBe(
      false,
    );
  });

  test("a current config error revokes the hidden panel and keeps the existing error toast", async () => {
    getAgentDevServerStatus.mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000));
    updateAgentDevServerConfig.mockRejectedValueOnce(new Error("config transport failed"));

    await renderRevokingPanel("session-a");
    await flush();
    await saveCommand("run command");

    expect(container.innerHTML).toBe("");
    expect(toastError).toHaveBeenCalledWith("config transport failed");
  });

  test("does not let a delayed config response re-admit after Stop publishes stopped", async () => {
    const config = Promise.withResolvers<AgentDevServerStatus>();
    getAgentDevServerStatus.mockResolvedValue(runtimeStatus("session-a", "running", 3000));
    updateAgentDevServerConfig.mockImplementationOnce(async () => config.promise);
    stopAgentDevServer.mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000));

    await renderReentryProbe("session-a");
    await flush();
    await saveCommand("run command");
    await act(async () => button("Stop").click());
    expect(runtimeAdmission()).toBe("no");

    await act(async () => config.resolve(runtimeStatus("session-a", "running", 3000)));

    expect(runtimeAdmission()).toBe("no");
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  test("does not let a delayed config response re-admit after a poll publishes exited", async () => {
    const config = Promise.withResolvers<AgentDevServerStatus>();
    let poll: (() => void) | undefined;
    Object.defineProperty(window, "setInterval", {
      configurable: true,
      value: (callback: () => void) => {
        poll = callback;
        return 17;
      },
    });
    Object.defineProperty(window, "clearInterval", { configurable: true, value: () => undefined });
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000))
      .mockResolvedValueOnce(runtimeStatus("session-a", "exited", 3000));
    updateAgentDevServerConfig.mockImplementationOnce(async () => config.promise);

    await renderReentryProbe("session-a");
    await flush();
    await saveCommand("run command");
    await act(async () => poll?.());
    await flush();
    expect(runtimeAdmission()).toBe("no");

    await act(async () => config.resolve(runtimeStatus("session-a", "running", 3000)));

    expect(runtimeAdmission()).toBe("no");
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  test("keeps a config save valid across a same-process running refresh", async () => {
    const config = Promise.withResolvers<AgentDevServerStatus>();
    getAgentDevServerStatus.mockResolvedValue(runtimeStatus("session-a", "running", 3000));
    updateAgentDevServerConfig.mockImplementationOnce(async () => config.promise);

    await render("session-a");
    await flush();
    await saveCommand("run command");
    liveStatusRevision = 1;
    await render("session-a");
    await flush();
    await act(async () => config.resolve(runtimeStatus("session-a", "running", 3000)));

    expect(toastSuccess).toHaveBeenCalledWith("Run command updated");
    expect(button("Stop")).toBeDefined();
  });

  test("invalidates a delayed config response when a refresh observes a new running process", async () => {
    const config = Promise.withResolvers<AgentDevServerStatus>();
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000))
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 5000));
    updateAgentDevServerConfig.mockImplementationOnce(async () => config.promise);

    await render("session-a");
    await flush();
    await saveCommand("run command");
    liveStatusRevision = 1;
    await render("session-a");
    await flush();
    expect(container.textContent).toContain("http://127.0.0.1:5000/");

    await act(async () => config.resolve(runtimeStatus("session-a", "running", 3000)));

    expect(container.textContent).toContain("http://127.0.0.1:5000/");
    expect(container.textContent).not.toContain("http://127.0.0.1:3000/");
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  test("ignores a delayed config error after a refresh observes a new running process", async () => {
    const config = Promise.withResolvers<AgentDevServerStatus>();
    let unavailable = 0;
    const onStatusUnavailable = () => {
      unavailable += 1;
    };
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000))
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 5000));
    updateAgentDevServerConfig.mockImplementationOnce(async () => config.promise);

    await render("session-a", undefined, onStatusUnavailable);
    await flush();
    await saveCommand("run command");
    liveStatusRevision = 1;
    await render("session-a", undefined, onStatusUnavailable);
    await flush();
    expect(container.textContent).toContain("http://127.0.0.1:5000/");

    await act(async () => config.reject(new Error("stale process-A config failure")));

    expect(container.textContent).toContain("http://127.0.0.1:5000/");
    expect(unavailable).toBe(0);
    expect(toastError).not.toHaveBeenCalled();
  });

  test("publishes the authoritative Stop status to its outer admission owner", async () => {
    const observed: AgentDevServerStatus[] = [];
    getAgentDevServerStatus.mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000));
    stopAgentDevServer.mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000));

    await render("session-a", (status) => observed.push(status));
    await flush();
    await act(async () => button("Stop").click());

    expect(observed.map((status) => status.state)).toEqual(["running", "stopped"]);
  });

  test("keeps a failed Stop actionable when reconciliation still sees the app running", async () => {
    let unavailable = 0;
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000))
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000));
    stopAgentDevServer.mockRejectedValueOnce(new Error("Stop transport closed"));

    await render("session-a", undefined, () => {
      unavailable += 1;
    });
    await flush();
    await act(async () => button("Stop").click());
    await flush();

    expect(unavailable).toBe(0);
    expect(container.textContent).toContain("Stop transport closed");
    expect(container.textContent).toContain("http://127.0.0.1:3000/");
    expect(button("Stop").disabled).toBe(false);
    expect(toastError).toHaveBeenCalledWith("Stop transport closed");
  });

  test("accepts a reconciled stopped state after the Stop response is lost", async () => {
    const observed: AgentDevServerStatus[] = [];
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000))
      .mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000));
    stopAgentDevServer.mockRejectedValueOnce(new Error("Stop transport closed"));

    await render("session-a", (status) => observed.push(status));
    await flush();
    await act(async () => button("Stop").click());
    await flush();

    expect(observed.map((status) => status.state)).toEqual(["running", "stopped"]);
    expect(container.textContent).not.toContain("Stop transport closed");
    expect(toastError).not.toHaveBeenCalled();
  });

  test("publishes a current-session status transport error to its outer admission owner", async () => {
    let unavailable = 0;
    getAgentDevServerStatus.mockRejectedValueOnce(new Error("status transport unavailable"));

    await render("session-a", undefined, () => {
      unavailable += 1;
    });
    await flush();

    expect(unavailable).toBe(1);
    expect(container.textContent).toContain("status transport unavailable");
  });

  test("revokes admission when Restart stops the app but its replacement Start fails", async () => {
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000))
      .mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000));
    stopAgentDevServer.mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000));
    startAgentDevServer.mockRejectedValueOnce(new Error("replacement Start failed"));

    await renderRevokingPanel("session-a");
    await flush();
    await act(async () => button("Restart").click());
    await flush();

    expect(container.innerHTML).toBe("");
    expect(toastError).toHaveBeenCalledWith("replacement Start failed");
  });

  test("re-reads the true runtime state after a failed Restart", async () => {
    // A restart whose Start leg aborts client-side (e.g. request deadline)
    // may still be finishing on the worker. The panel must reconcile with
    // the true runtime state instead of keeping the pre-restart snapshot.
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000))
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 4000));
    stopAgentDevServer.mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000));
    startAgentDevServer.mockRejectedValueOnce(new Error("Restart start timed out"));

    await render("session-a");
    await flush();
    await act(async () => button("Restart").click());
    await flush();

    expect(getAgentDevServerStatus).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain("Restart start timed out");
    expect(container.textContent).toContain("http://127.0.0.1:4000/");
    expect(toastError).not.toHaveBeenCalled();
  });

  test("keeps the hidden App route mounted while a lost Restart response reconciles to running", async () => {
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000))
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 4000));
    stopAgentDevServer.mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000));
    startAgentDevServer.mockRejectedValueOnce(new Error("Restart transport closed"));

    await renderRevokingPanel("session-a");
    await flush();
    await act(async () => button("Restart").click());
    await flush();

    expect(container.innerHTML).not.toBe("");
    expect(container.textContent).toContain("http://127.0.0.1:4000/");
    expect(container.textContent).not.toContain("Restart transport closed");
    expect(toastError).not.toHaveBeenCalled();
  });

  test("keeps a failed Restart actionable when reconciliation still sees the old process", async () => {
    const oldProcess = runtimeStatus("session-a", "running", 3000);
    getAgentDevServerStatus.mockResolvedValueOnce(oldProcess).mockResolvedValueOnce(oldProcess);
    stopAgentDevServer.mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000));
    startAgentDevServer.mockRejectedValueOnce(new Error("Restart transport closed"));

    await render("session-a");
    await flush();
    await act(async () => button("Restart").click());
    await flush();

    expect(container.textContent).toContain("Restart transport closed");
    expect(container.textContent).toContain("http://127.0.0.1:3000/");
    expect(toastError).toHaveBeenCalledWith("Restart transport closed");
  });

  test("waits through a busy status read after a lost Restart response", async () => {
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000))
      .mockRejectedValueOnce(new Error("App runtime operation is still in progress"))
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 4000));
    stopAgentDevServer.mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000));
    startAgentDevServer.mockRejectedValueOnce(new Error("Restart transport closed"));

    await render("session-a");
    await flush();
    await act(async () => button("Restart").click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 300)));

    expect(getAgentDevServerStatus).toHaveBeenCalledTimes(3);
    expect(container.textContent).not.toContain("Restart transport closed");
    expect(container.textContent).toContain("http://127.0.0.1:4000/");
    expect(toastError).not.toHaveBeenCalled();
  });

  test("uses the monotonic log index to avoid duplicate React keys", () => {
    const line = { ts: "2026-06-30T10:00:00.000Z", stream: "stdout" as const, text: "same" };

    expect(runtimeLogLineKey(line, 0)).not.toBe(runtimeLogLineKey(line, 1));
  });

  test("flags a restart only while running with an edited command", () => {
    expect(
      devServerRestartRequired({ state: "running", command: "bun run dev", configuredCommand: "bun run api" }),
    ).toBe(true);
    expect(
      devServerRestartRequired({ state: "running", command: "bun run dev", configuredCommand: "bun run dev" }),
    ).toBe(false);
    expect(
      devServerRestartRequired({ state: "stopped", command: "bun run dev", configuredCommand: "bun run api" }),
    ).toBe(false);
  });

  test("flags a restart when the install command was edited while running", () => {
    const running = { state: "running", command: "bun run dev", configuredCommand: "bun run dev" };

    expect(
      devServerRestartRequired({ ...running, installCommand: "bun install", configuredInstallCommand: "npm ci" }),
    ).toBe(true);
    expect(
      devServerRestartRequired({
        ...running,
        installCommand: "bun install",
        configuredInstallCommand: "bun install",
      }),
    ).toBe(false);
    expect(
      devServerRestartRequired({ ...running, installCommand: "bun install", configuredInstallCommand: null }),
    ).toBe(true);
    expect(devServerRestartRequired({ ...running, installCommand: null, configuredInstallCommand: null })).toBe(false);
  });

  test("does not let a deferred SSE refresh overwrite a completed Start response", async () => {
    let resolveStale!: (status: AgentDevServerStatus) => void;
    const stale = new Promise<AgentDevServerStatus>((resolve) => {
      resolveStale = resolve;
    });
    getAgentDevServerStatus.mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000));
    getAgentDevServerStatus.mockImplementationOnce(async () => stale);
    startAgentDevServer.mockResolvedValue({
      devServer: runtimeStatus("session-a", "running", 4000),
      startFailed: false,
      error: null,
    });

    await render("session-a");
    await flush();
    liveStatusRevision = 1;
    await render("session-a");
    await flush();
    await act(async () => button("Start").click());
    expect(startAgentDevServer).not.toHaveBeenCalled();

    await act(async () => resolveStale(runtimeStatus("session-a", "stopped", 3000)));
    await flush();
    expect(container.textContent).toContain("http://127.0.0.1:4000/");
    expect(container.textContent).not.toContain("http://127.0.0.1:3000/");
  });

  test("keeps an in-flight Start busy through a passive SSE refresh", async () => {
    let resolveStart!: (result: {
      devServer: AgentDevServerStatus;
      startFailed: boolean;
      error: string | null;
    }) => void;
    const startResult = new Promise<{ devServer: AgentDevServerStatus; startFailed: boolean; error: string | null }>(
      (resolve) => {
        resolveStart = resolve;
      },
    );
    getAgentDevServerStatus.mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000));
    startAgentDevServer.mockImplementationOnce(async () => startResult);

    await render("session-a");
    await flush();
    await act(async () => button("Start").click());
    expect(button("Start").disabled).toBe(true);
    expect(container.textContent).toContain("Starting");

    liveStatusRevision = 1;
    await render("session-a");
    await flush();
    expect(button("Start").disabled).toBe(true);
    expect(container.textContent).toContain("Starting");
    expect(getAgentDevServerStatus).toHaveBeenCalledTimes(1);

    await act(async () =>
      resolveStart({ devServer: runtimeStatus("session-a", "running", 4000), startFailed: false, error: null }),
    );
    expect(container.textContent).toContain("http://127.0.0.1:4000/");
    expect(button("Stop").disabled).toBe(false);
  });

  test("leaves Starting and re-enables controls when Start rejects", async () => {
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000))
      .mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000));
    startAgentDevServer.mockRejectedValueOnce(new Error("Start timed out"));

    await render("session-a");
    await flush();
    await act(async () => button("Start").click());
    await flush();

    expect(container.textContent).not.toContain("Starting");
    expect(container.textContent).toContain("Start timed out");
    expect(button("Start").disabled).toBe(false);
    expect(getAgentDevServerStatus).toHaveBeenCalledTimes(2);
    expect(toastError).toHaveBeenCalledWith("Start timed out");
  });

  test("clears a transport error when the authoritative refresh finds Start running", async () => {
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000))
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 4000));
    startAgentDevServer.mockRejectedValueOnce(new Error("Start transport closed"));

    await render("session-a");
    await flush();
    await act(async () => button("Start").click());
    await flush();

    expect(container.textContent).not.toContain("Start transport closed");
    expect(container.textContent).toContain("http://127.0.0.1:4000/");
    expect(toastError).not.toHaveBeenCalled();
  });

  test("does not toast an old Start transport error after a same-session retry succeeds", async () => {
    const firstReconciliation = Promise.withResolvers<AgentDevServerStatus>();
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000))
      .mockImplementationOnce(async () => firstReconciliation.promise);
    startAgentDevServer.mockRejectedValueOnce(new Error("First Start transport closed")).mockResolvedValueOnce({
      devServer: runtimeStatus("session-a", "running", 4000),
      startFailed: false,
      error: null,
    });

    await render("session-a");
    await flush();
    await act(async () => button("Start").click());
    await flush();
    await act(async () => button("Start").click());
    await flush();

    expect(startAgentDevServer).toHaveBeenCalledTimes(1);
    await act(async () => firstReconciliation.resolve(runtimeStatus("session-a", "stopped", 3000)));
    await flush();

    expect(container.textContent).toContain("http://127.0.0.1:4000/");
    expect(toastError).not.toHaveBeenCalled();
  });

  test("dispatches the backend start call once the runtime status resolves", async () => {
    getAgentDevServerStatus.mockResolvedValueOnce(runtimeStatus("session-a", "stopped", 3000));
    startAgentDevServer.mockResolvedValueOnce({
      devServer: runtimeStatus("session-a", "running", 3000),
      startFailed: false,
      error: null,
    });

    await render("session-a");
    await flush();

    expect(button("Start").disabled).toBe(false);
    await act(async () => button("Start").click());
    await flush();

    expect(startAgentDevServer).toHaveBeenCalledTimes(1);
    expect(startAgentDevServer).toHaveBeenCalledWith("session-a");
  });

  test("stays honestly disabled — not stuck 'detecting' — when the runtime status is unreachable", async () => {
    getAgentDevServerStatus.mockRejectedValueOnce(new Error("control plane unreachable"));

    await render("session-a");
    await flush();

    // A status fetch that never lands must not read as "still checking"
    // forever: that presents as a stuck/dead Start button with no reason.
    expect(container.textContent).toContain("unavailable");
    expect(container.textContent).toContain("control plane unreachable");
    expect(container.textContent).not.toContain("Checking app runtime");
    expect(button("Start").disabled).toBe(true);

    await act(async () => button("Start").click());
    await flush();

    expect(startAgentDevServer).not.toHaveBeenCalled();
  });

  test("polls a running app so an out-of-band exit becomes visible", async () => {
    let poll: (() => void) | undefined;
    const clearInterval = mock(() => undefined);
    Object.defineProperty(window, "setInterval", {
      configurable: true,
      value: (callback: () => void, delay: number) => {
        expect(delay).toBe(2_000);
        poll = callback;
        return 17;
      },
    });
    Object.defineProperty(window, "clearInterval", { configurable: true, value: clearInterval });
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000))
      .mockResolvedValueOnce(runtimeStatus("session-a", "exited", 3000));

    await render("session-a");
    await flush();
    expect(poll).toBeDefined();
    expect(button("Stop")).toBeDefined();

    await act(async () => poll?.());
    await flush();

    expect(getAgentDevServerStatus).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("App server failed");
    expect(button("Start")).toBeDefined();
    expect(clearInterval).toHaveBeenCalledWith(17);
  });

  test("does not render Open or an iframe when the provider has not confirmed a preview route", async () => {
    const unconfirmed = runtimeStatus("session-a", "running", 3000);
    unconfirmed.url = "";
    unconfirmed.config.url = "";
    getAgentDevServerStatus.mockResolvedValueOnce(unconfirmed);

    await render("session-a");
    await flush();

    expect(container.textContent).not.toContain("Open");
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.textContent).not.toContain("127.0.0.1");
  });

  test("keeps an in-flight Stop busy through a passive SSE refresh", async () => {
    let resolveRefresh!: (status: AgentDevServerStatus) => void;
    let resolveStop!: (status: AgentDevServerStatus) => void;
    const passiveRefresh = new Promise<AgentDevServerStatus>((resolve) => {
      resolveRefresh = resolve;
    });
    const stopped = new Promise<AgentDevServerStatus>((resolve) => {
      resolveStop = resolve;
    });
    getAgentDevServerStatus.mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000));
    getAgentDevServerStatus.mockImplementationOnce(async () => passiveRefresh);
    stopAgentDevServer.mockImplementationOnce(async () => stopped);

    await render("session-a");
    await flush();
    await act(async () => button("Stop").click());
    expect(button("Stop").disabled).toBe(true);

    liveStatusRevision = 1;
    await render("session-a");
    await flush();
    await act(async () => resolveRefresh(runtimeStatus("session-a", "running", 3000)));
    expect(button("Stop").disabled).toBe(true);

    await act(async () => resolveStop(runtimeStatus("session-a", "stopped", 4000)));
    expect(container.textContent).toContain("http://127.0.0.1:4000/");
    expect(button("Start").disabled).toBe(false);
  });

  test("keeps an in-flight Restart busy through a passive SSE refresh", async () => {
    let resolveRefresh!: (status: AgentDevServerStatus) => void;
    let resolveStop!: (status: AgentDevServerStatus) => void;
    let resolveStart!: (result: {
      devServer: AgentDevServerStatus;
      startFailed: boolean;
      error: string | null;
    }) => void;
    const passiveRefresh = new Promise<AgentDevServerStatus>((resolve) => {
      resolveRefresh = resolve;
    });
    const stopped = new Promise<AgentDevServerStatus>((resolve) => {
      resolveStop = resolve;
    });
    const started = new Promise<{ devServer: AgentDevServerStatus; startFailed: boolean; error: string | null }>(
      (resolve) => {
        resolveStart = resolve;
      },
    );
    getAgentDevServerStatus.mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000));
    getAgentDevServerStatus.mockImplementationOnce(async () => passiveRefresh);
    stopAgentDevServer.mockImplementationOnce(async () => stopped);
    startAgentDevServer.mockImplementationOnce(async () => started);

    await render("session-a");
    await flush();
    await act(async () => button("Restart").click());
    expect(button("Restart").disabled).toBe(true);

    liveStatusRevision = 1;
    await render("session-a");
    await flush();
    await act(async () => resolveRefresh(runtimeStatus("session-a", "running", 3000)));
    expect(button("Restart").disabled).toBe(true);

    await act(async () => resolveStop(runtimeStatus("session-a", "stopped", 3000)));
    await act(async () =>
      resolveStart({ devServer: runtimeStatus("session-a", "running", 4000), startFailed: false, error: null }),
    );
    expect(container.textContent).toContain("http://127.0.0.1:4000/");
    expect(button("Restart").disabled).toBe(false);
  });

  test("waits for an in-flight status read before dispatching Restart", async () => {
    let poll: (() => void) | undefined;
    const passiveRefresh = Promise.withResolvers<AgentDevServerStatus>();
    const stopped = Promise.withResolvers<AgentDevServerStatus>();
    const started = Promise.withResolvers<{
      devServer: AgentDevServerStatus;
      startFailed: boolean;
      error: string | null;
    }>();
    Object.defineProperty(window, "setInterval", {
      configurable: true,
      value: (callback: () => void) => {
        poll = callback;
        return 19;
      },
    });
    Object.defineProperty(window, "clearInterval", { configurable: true, value: mock(() => undefined) });
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000))
      .mockImplementationOnce(async () => passiveRefresh.promise);
    stopAgentDevServer.mockImplementationOnce(async () => stopped.promise);
    startAgentDevServer.mockImplementationOnce(async () => started.promise);

    await render("session-a");
    await flush();
    await act(async () => poll?.());
    await act(async () => button("Restart").click());

    expect(button("Restart").disabled).toBe(true);
    expect(stopAgentDevServer).not.toHaveBeenCalled();

    await act(async () => passiveRefresh.resolve(runtimeStatus("session-a", "running", 3000)));
    await flush();
    expect(stopAgentDevServer).toHaveBeenCalledTimes(1);

    await act(async () => stopped.resolve(runtimeStatus("session-a", "stopped", 3000)));
    await act(async () =>
      started.resolve({
        devServer: runtimeStatus("session-a", "running", 4000),
        startFailed: false,
        error: null,
      }),
    );
    expect(container.textContent).toContain("http://127.0.0.1:4000/");
    expect(button("Restart").disabled).toBe(false);
  });

  test("keeps the hidden App route admitted when a passive refresh is busy", async () => {
    let unavailable = 0;
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000))
      .mockRejectedValueOnce(
        new ApiError({ status: 409, body: { message: "App runtime operation is still in progress" } }),
      );
    const onUnavailable = () => {
      unavailable += 1;
    };
    await render("session-a", undefined, onUnavailable);
    await flush();

    liveStatusRevision = 1;
    await render("session-a", undefined, onUnavailable);
    await flush();

    expect(unavailable).toBe(0);
    expect(container.textContent).toContain("http://127.0.0.1:3000/");
    expect(button("Restart").disabled).toBe(false);
  });

  test("surfaces a non-busy passive status failure", async () => {
    let unavailable = 0;
    getAgentDevServerStatus
      .mockResolvedValueOnce(runtimeStatus("session-a", "running", 3000))
      .mockRejectedValueOnce(new ApiError({ status: 500, body: { message: "Status control plane failed" } }));
    await render("session-a", undefined, () => {
      unavailable += 1;
    });
    await flush();

    liveStatusRevision = 1;
    await render("session-a", undefined, () => {
      unavailable += 1;
    });
    await flush();

    expect(unavailable).toBe(1);
    expect(container.textContent).toContain("Status control plane failed");
    expect(toastError).not.toHaveBeenCalled();
  });

  test("does not let a deferred session-A status replace the active session-B status", async () => {
    let resolveA!: (status: AgentDevServerStatus) => void;
    const statusA = new Promise<AgentDevServerStatus>((resolve) => {
      resolveA = resolve;
    });
    getAgentDevServerStatus.mockImplementation((sessionId) =>
      sessionId === "session-a" ? statusA : Promise.resolve(runtimeStatus("session-b", "running", 5000)),
    );

    await render("session-a");
    await render("session-b");
    await flush();
    expect(container.textContent).toContain("http://127.0.0.1:5000/");

    await act(async () => resolveA(runtimeStatus("session-a", "stopped", 3000)));
    expect(container.textContent).toContain("http://127.0.0.1:5000/");
    expect(container.textContent).not.toContain("http://127.0.0.1:3000/");
  });

  test("ignores a stale session-A config response after switching to session B", async () => {
    const configA = Promise.withResolvers<AgentDevServerStatus>();
    const observed: string[] = [];
    getAgentDevServerStatus.mockImplementation((sessionId) =>
      Promise.resolve(runtimeStatus(sessionId, "running", sessionId === "session-a" ? 3000 : 5000)),
    );
    updateAgentDevServerConfig.mockImplementationOnce(async () => configA.promise);

    await render("session-a", (status) => observed.push(`${status.sessionId}:${status.state}`));
    await flush();
    await saveCommand("run command");
    await render("session-b", (status) => observed.push(`${status.sessionId}:${status.state}`));
    await flush();
    await act(async () => configA.resolve(runtimeStatus("session-a", "stopped", 3000)));

    expect(container.textContent).toContain("http://127.0.0.1:5000/");
    expect(container.textContent).not.toContain("http://127.0.0.1:3000/");
    expect(observed).not.toContain("session-a:stopped");
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  test("ignores a stale session-A config error after switching to session B", async () => {
    const configA = Promise.withResolvers<AgentDevServerStatus>();
    let unavailable = 0;
    getAgentDevServerStatus.mockImplementation((sessionId) =>
      Promise.resolve(runtimeStatus(sessionId, "running", sessionId === "session-a" ? 3000 : 5000)),
    );
    updateAgentDevServerConfig.mockImplementationOnce(async () => configA.promise);

    await render("session-a", undefined, () => {
      unavailable += 1;
    });
    await flush();
    await saveCommand("run command");
    await render("session-b", undefined, () => {
      unavailable += 1;
    });
    await flush();
    await act(async () => configA.reject(new Error("stale session-A config failure")));

    expect(container.textContent).toContain("http://127.0.0.1:5000/");
    expect(unavailable).toBe(0);
    expect(toastError).not.toHaveBeenCalled();
  });

  test("clears session-A presentation and shows loading while session-B's fresh status is deferred", async () => {
    let resolveB!: (status: AgentDevServerStatus) => void;
    const statusB = new Promise<AgentDevServerStatus>((resolve) => {
      resolveB = resolve;
    });
    let sessionARequests = 0;
    getAgentDevServerStatus.mockImplementation((sessionId) => {
      if (sessionId === "session-b") return statusB;
      sessionARequests++;
      return sessionARequests === 1
        ? Promise.resolve(runtimeStatus("session-a", "running", 3000))
        : Promise.reject(new Error("session-A status failed"));
    });

    await render("session-a");
    await flush();
    expect(button("Stop")).toBeDefined();
    expect(container.querySelector("iframe")).not.toBeNull();
    // A hidden tab never unloads the running app: its route and form state live only in the frame.
    expect(container.querySelector("iframe")?.hasAttribute("data-keep-running-hidden")).toBe(true);

    liveStatusRevision = 1;
    await render("session-a");
    await flush();
    expect(container.textContent).toContain("session-A status failed");

    await render("session-b");
    await flush();

    expect(container.textContent).not.toContain("http://127.0.0.1:3000/");
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.textContent).not.toContain("session-A status failed");
    expect(container.textContent).not.toContain("Stop");
    expect(container.textContent).toContain("detecting");

    await act(async () => resolveB(runtimeStatus("session-b", "running", 5000)));
    expect(container.textContent).toContain("http://127.0.0.1:5000/");
    expect(button("Stop")).toBeDefined();
  });
});
