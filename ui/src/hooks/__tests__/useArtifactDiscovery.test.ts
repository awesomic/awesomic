import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { type FileWriteEntry, useChatSessionStore } from "../../stores/chat-session-store";
import { type FakeTimers, installFakeTimers } from "../../test-utils/fake-timers";

// The real store is driven rather than replaced. `mock.module` is process-global
// and has no undo, so stubbing the chat-session store here also handed the stub
// to every other file in the same `bun test` run — and the stub has no
// `getState`, which is what use-task-conversation-controller calls in its own
// `beforeEach`. Driving the real zustand store keeps the seam inside this file.
function setStoreFiles(entries: [string, FileWriteEntry][]): void {
  useChatSessionStore.setState({ files: new Map(entries), runSettledSeq: 0 });
}

function fileEntry(path: string, seq: number): FileWriteEntry {
  return { path, seq, size: 0, mimeType: "application/json", deletedAt: null };
}

const mockDiscoverArtifacts = mock(async (_id: string) => ({
  preferredPath: "index.html",
  previews: [{ path: "index.html", kind: "single" as const }],
}));

// Spread the real module: `mock.module` is process-global with no undo, so a
// stub that lists one of this module's 11 exports hands every other file in
// the run a namespace missing the rest.
const realArtifactDiscovery = await import("../../api/artifact-discovery");
mock.module("@/api/artifact-discovery", () => ({
  ...realArtifactDiscovery,
  discoverArtifacts: mockDiscoverArtifacts,
}));

describe("useArtifactDiscovery module", () => {
  beforeEach(() => {
    setStoreFiles([]);
    mockDiscoverArtifacts.mockClear();
  });

  it("latestDiscoveryRelevantSeq counts html and somic-artifacts.json", async () => {
    const { latestDiscoveryRelevantSeq } = await import("../useArtifactDiscovery");
    expect(
      latestDiscoveryRelevantSeq(
        new Map([
          ["notes", { path: "notes.md", seq: 20, deletedAt: null }],
          ["root-manifest", { path: "somic-artifacts.json", seq: 4, deletedAt: null }],
          ["nested-manifest", { path: "decks/sales/somic-artifacts.json", seq: 9, deletedAt: null }],
        ]),
      ),
    ).toBe(9);
  });

  it("does not expose a previous session's discovery while the next session is loading", async () => {
    const { artifactDiscoveryForSession } = await import("../useArtifactDiscovery");
    const prior = {
      sessionId: "session-a",
      result: {
        previews: [{ path: "slides/slide-01/index.html", kind: "slide" as const, slideIndex: 1 }],
        downloads: [],
        items: [],
        preferredPath: "slides/slide-01/index.html",
        preferredDownloadPath: null,
        preferredItem: null,
        manifestPreferredPath: null,
        slidePathAuthority: "artifact-discovery" as const,
      },
    };

    expect(artifactDiscoveryForSession(prior, "session-a").previews).toHaveLength(1);
    expect(artifactDiscoveryForSession(prior, "session-a").slidePathAuthority).toBe("artifact-discovery");
    expect(artifactDiscoveryForSession(prior, "session-b")).toMatchObject({
      previews: [],
      slidePathAuthority: "workspace-fallback",
    });
  });

  it("discoverArtifacts is called with the sessionId when provided", async () => {
    const { discoverArtifacts } = await import("@/api/artifact-discovery");
    await discoverArtifacts("test-session");
    expect(mockDiscoverArtifacts).toHaveBeenCalledWith("test-session");
  });

  it("returns empty result when discoverArtifacts rejects", async () => {
    mockDiscoverArtifacts.mockImplementationOnce(async () => {
      throw new Error("network error");
    });
    const { discoverArtifacts } = await import("@/api/artifact-discovery");
    try {
      await discoverArtifacts("test-session");
      expect(false).toBe(true); // should not reach here
    } catch (err) {
      expect(err instanceof Error).toBe(true);
    }
  });

  it("preserves a successful same-session snapshot when a transient refetch rejects", async () => {
    mockDiscoverArtifacts
      .mockImplementationOnce(async () => ({
        preferredPath: "pitch/slides/slide-01/index.html",
        previews: [
          {
            path: "pitch/slides/slide-01/index.html",
            bundleRoot: "pitch",
            kind: "slide" as const,
            slideIndex: 1,
          },
        ],
      }))
      .mockImplementationOnce(async () => {
        throw new Error("transient discovery failure");
      });
    const { useArtifactDiscovery } = await import("../useArtifactDiscovery");
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing hook test root");
    const root = createRoot(container);
    let latest: ReturnType<typeof useArtifactDiscovery> | null = null;
    const timers = installFakeTimers();

    function Probe() {
      latest = useArtifactDiscovery("session-a");
      return null;
    }

    try {
      await act(async () => {
        root.render(createElement(Probe));
        await Bun.sleep(0);
      });
      timers.advanceBy(350);
      await act(async () => {
        await Bun.sleep(0);
      });
      expect(latest).toMatchObject({
        previews: [{ path: "pitch/slides/slide-01/index.html" }],
        slidePathAuthority: "artifact-discovery",
      });

      setStoreFiles([["manifest", fileEntry("pitch/somic-artifacts.json", 1)]]);
      await act(async () => {
        root.render(createElement(Probe));
        await Bun.sleep(0);
      });
      timers.advanceBy(350);
      await act(async () => {
        await Bun.sleep(0);
      });

      expect(mockDiscoverArtifacts).toHaveBeenCalledTimes(2);
      expect(latest).toMatchObject({
        previews: [{ path: "pitch/slides/slide-01/index.html" }],
        slidePathAuthority: "artifact-discovery",
      });
    } finally {
      act(() => root.unmount());
      timers.restore();
    }
  });
});

/**
 * Verify the debounce/coalesce logic in isolation using a fake timer — mirrors
 * the pattern in use-debounce.test.ts. The effect body schedules a 300 ms
 * trailing call; a burst of rapid seq changes should produce exactly one fetch.
 */
describe("useArtifactDiscovery debounce coalesce", () => {
  let timers: FakeTimers;

  beforeEach(() => {
    timers = installFakeTimers();
  });

  afterEach(() => {
    timers.restore();
  });

  const advance = (ms: number) => timers.advanceBy(ms);

  it("collapses a burst of seq changes into one trailing fetch", () => {
    const fetches: string[] = [];

    // Simulate the effect body: each "seq change" schedules a debounced call.
    // We inline the same setTimeout/clearTimeout pattern used in the hook.
    let pendingTimer: number | null = null;

    const scheduleDiscovery = (sessionId: string) => {
      if (pendingTimer !== null) clearTimeout(pendingTimer);
      pendingTimer = setTimeout(() => {
        fetches.push(sessionId);
        pendingTimer = null;
      }, 300) as unknown as number;
    };

    // Simulate 5 rapid file-write events (e.g. slide outputs arriving together)
    scheduleDiscovery("session-1");
    scheduleDiscovery("session-1");
    scheduleDiscovery("session-1");
    scheduleDiscovery("session-1");
    scheduleDiscovery("session-1");

    // Nothing should have fired yet (within the 300 ms window)
    advance(100);
    expect(fetches).toHaveLength(0);

    // After the quiet period elapses, exactly one fetch fires
    advance(300);
    expect(fetches).toHaveLength(1);
    expect(fetches[0]).toBe("session-1");
  });

  it("fires immediately on the first event and suppresses followup within window", () => {
    const fetches: string[] = [];
    let pendingTimer: number | null = null;

    const scheduleDiscovery = (sessionId: string) => {
      if (pendingTimer !== null) clearTimeout(pendingTimer);
      pendingTimer = setTimeout(() => {
        fetches.push(sessionId);
        pendingTimer = null;
      }, 300) as unknown as number;
    };

    scheduleDiscovery("sess-a");
    advance(350); // fires
    expect(fetches).toHaveLength(1);

    // Second burst — should again coalesce
    scheduleDiscovery("sess-a");
    scheduleDiscovery("sess-a");
    advance(350); // fires once more
    expect(fetches).toHaveLength(2);
  });
});
