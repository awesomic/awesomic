import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TalentTaskTypes } from "../../api/talent-task-types";

interface AuthState {
  user: { teamId: string | null } | null;
}

const authState: AuthState = { user: { teamId: "team-a" } };

// Stubbed before the hook is imported so the hook's own module graph stays light
// and the team can be changed between renders.
mock.module("../../stores/auth-store", () => ({
  useAuthStore: (selector: (state: AuthState) => unknown) => selector(authState),
}));

const getTalentTaskTypesMock = mock(async (_signal?: AbortSignal): Promise<TalentTaskTypes> => catalog("team-a", true));

mock.module("../../api/talent-task-types", () => ({
  getTalentTaskTypes: (signal?: AbortSignal) => getTalentTaskTypesMock(signal),
}));

const { useTalentTaskTypes } = await import("../use-talent-task-types");

let mountedRoot: Root | null = null;
const observed: Array<TalentTaskTypes | undefined> = [];

function catalog(teamId: string, canSubmit: boolean): TalentTaskTypes {
  return {
    taskTypes: [{ id: `${teamId}-human`, slug: null, title: `Human (${teamId})` }],
    canSubmit,
    reasonCode: null,
  };
}

function setupProbe() {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    location: window.location,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  mountedRoot = createRoot(container);

  function Probe({ enabled }: { enabled: boolean }) {
    const result = useTalentTaskTypes(enabled);
    observed.push(result.data);
    settledSeen.push(result.settled);
    return createElement("div", null, result.data?.canSubmit ? "can-order" : "no-badges");
  }

  return { container, Probe };
}

async function renderAndSettle(Probe: (props: { enabled: boolean }) => unknown, enabled: boolean) {
  await act(async () => {
    mountedRoot?.render(createElement(Probe as (props: { enabled: boolean }) => unknown, { enabled }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

const settledSeen: boolean[] = [];

function latest(): TalentTaskTypes | undefined {
  return observed[observed.length - 1];
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  authState.user = { teamId: "team-a" };
  observed.length = 0;
  settledSeen.length = 0;
  getTalentTaskTypesMock.mockClear();
  getTalentTaskTypesMock.mockImplementation(async () => catalog("team-a", true));
});

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
});

describe("useTalentTaskTypes", () => {
  test("does not fetch while the composer is in Agent mode", async () => {
    const { Probe } = setupProbe();
    await renderAndSettle(Probe, false);

    expect(getTalentTaskTypesMock).not.toHaveBeenCalled();
    expect(latest()).toBeUndefined();
  });

  test("fetches once when Human mode flips on, and not again on every render", async () => {
    const { Probe } = setupProbe();
    await renderAndSettle(Probe, false);
    await renderAndSettle(Probe, true);
    expect(getTalentTaskTypesMock).toHaveBeenCalledTimes(1);
    expect(latest()?.canSubmit).toBe(true);

    await renderAndSettle(Probe, true);
    await renderAndSettle(Probe, true);
    expect(getTalentTaskTypesMock).toHaveBeenCalledTimes(1);
  });

  test("aborts the in-flight read and ignores its stale response when teamId changes", async () => {
    const { Probe } = setupProbe();
    const signals: AbortSignal[] = [];
    let resolveFirst!: (value: TalentTaskTypes) => void;
    getTalentTaskTypesMock.mockImplementationOnce((signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      return new Promise<TalentTaskTypes>((resolve) => {
        resolveFirst = resolve;
      });
    });
    getTalentTaskTypesMock.mockImplementationOnce(async (signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      return catalog("team-b", true);
    });

    await renderAndSettle(Probe, true);
    expect(signals[0]?.aborted).toBe(false);

    authState.user = { teamId: "team-b" };
    await renderAndSettle(Probe, true);

    expect(getTalentTaskTypesMock).toHaveBeenCalledTimes(2);
    expect(signals[0]?.aborted).toBe(true);

    // The first team answers late; its data must not overwrite team-b's.
    await act(async () => {
      resolveFirst(catalog("team-a", true));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latest()?.taskTypes[0]?.title).toBe("Human (team-b)");
  });

  test("aborts the in-flight read on unmount", async () => {
    const { Probe } = setupProbe();
    const signals: AbortSignal[] = [];
    getTalentTaskTypesMock.mockImplementation((signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      return new Promise<TalentTaskTypes>(() => {});
    });

    await renderAndSettle(Probe, true);
    act(() => mountedRoot?.unmount());
    mountedRoot = null;

    expect(signals[0]?.aborted).toBe(true);
  });

  test("a failed read yields no badges rather than a throw", async () => {
    const { Probe } = setupProbe();
    getTalentTaskTypesMock.mockImplementation(async () => {
      throw new Error("network down");
    });

    await renderAndSettle(Probe, true);

    expect(latest()).toBeUndefined();
    // Answered, not loading: Planner mode (#5162) tells a failed read from one still in flight.
    expect(settledSeen[0]).toBe(false);
    expect(settledSeen.at(-1)).toBe(true);
  });

  test("a client who cannot order gets no badges", async () => {
    const { Probe } = setupProbe();
    getTalentTaskTypesMock.mockImplementation(async () => catalog("team-a", false));

    await renderAndSettle(Probe, true);

    expect(latest()?.canSubmit).toBe(false);
  });

  test("renders with no QueryClientProvider mounted, so useQuery cannot come back", async () => {
    const { Probe } = setupProbe();
    // Nothing in this file mounts a QueryClientProvider: any useQuery
    // reintroduction throws "No QueryClient set" during the render above.
    await renderAndSettle(Probe, true);

    expect(latest()?.canSubmit).toBe(true);
  });

  test("never exposes the previous team's badges while the new team's read is pending", async () => {
    const { container, Probe } = setupProbe();
    getTalentTaskTypesMock.mockImplementationOnce(async () => catalog("team-a", true));
    getTalentTaskTypesMock.mockImplementationOnce(() => new Promise<TalentTaskTypes>(() => {}));

    await renderAndSettle(Probe, true);
    expect(latest()?.taskTypes[0]?.title).toBe("Human (team-a)");
    expect(container.textContent).toBe("can-order");

    // Signed-in team switches; the new team's catalog has not resolved yet.
    authState.user = { teamId: "team-b" };
    await renderAndSettle(Probe, true);

    expect(getTalentTaskTypesMock).toHaveBeenCalledTimes(2);
    expect(latest()).toBeUndefined();
    expect(latest()?.taskTypes).toBeUndefined();
    expect(container.textContent).toBe("no-badges");
  });

  test("never re-exposes the previous catalog when Human mode is turned off and back on", async () => {
    const { container, Probe } = setupProbe();
    getTalentTaskTypesMock.mockImplementationOnce(async () => catalog("team-a", true));
    getTalentTaskTypesMock.mockImplementationOnce(() => new Promise<TalentTaskTypes>(() => {}));

    await renderAndSettle(Probe, true);
    expect(latest()?.canSubmit).toBe(true);

    await renderAndSettle(Probe, false);
    expect(latest()).toBeUndefined();

    // Re-entering Human mode starts a fresh read; the old catalog must not resurface while it pends.
    await renderAndSettle(Probe, true);

    expect(getTalentTaskTypesMock).toHaveBeenCalledTimes(2);
    expect(latest()).toBeUndefined();
    expect(container.textContent).toBe("no-badges");
  });
});
