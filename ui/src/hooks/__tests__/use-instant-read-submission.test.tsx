import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";

import { buildInstantReadSubmissionState } from "../../lib/instant-read-boot";
import { useInstantReadSubmission } from "../use-instant-read-submission";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;

function setupDom(): HTMLElement {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  mountedRoot = createRoot(container);
  return container as unknown as HTMLElement;
}

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
});

describe("useInstantReadSubmission", () => {
  test("retains local provenance while the active session resolves to the submitted session", async () => {
    const container = setupDom();
    let setActiveSessionId: (sessionId: string | null) => void = () => {
      throw new Error("probe not mounted");
    };

    function Probe() {
      const location = useLocation();
      const [activeSessionId, setActive] = useState<string | null>(null);
      const [locallySubmittedSessionId] = useInstantReadSubmission(activeSessionId);

      useEffect(() => {
        setActiveSessionId = setActive;
      }, []);

      return (
        <output
          data-active-session={activeSessionId ?? ""}
          data-local-session={locallySubmittedSessionId ?? ""}
          data-location-state={JSON.stringify(location.state)}
        />
      );
    }

    await act(async () => {
      mountedRoot?.render(
        <MemoryRouter
          initialEntries={[
            {
              pathname: "/tasks/task-1",
              state: buildInstantReadSubmissionState("session-1"),
            },
          ]}
        >
          <Probe />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });

    const probe = container.querySelector("output");
    expect(probe?.getAttribute("data-location-state")).toBe("null");
    expect(probe?.getAttribute("data-active-session")).toBe("");
    expect(probe?.getAttribute("data-local-session")).toBe("session-1");

    await act(async () => {
      setActiveSessionId("session-1");
    });

    expect(probe?.getAttribute("data-active-session")).toBe("session-1");
    expect(probe?.getAttribute("data-local-session")).toBe("session-1");

    await act(async () => {
      setActiveSessionId("session-2");
    });

    expect(probe?.getAttribute("data-local-session")).toBe("");
  });
});
