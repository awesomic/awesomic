import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";

const authApi = await import("../../api/auth");
const { useInternalAdmissionMode } = await import("../internal-admission");

let root: Root | null = null;

const originalGlobals = {
  window: (globalThis as Record<string, unknown>).window,
  document: (globalThis as Record<string, unknown>).document,
  IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
};

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  mock.restore();
  // Other lib suites assume a window-less runtime; do not leak this DOM into them.
  for (const [key, value] of Object.entries(originalGlobals)) {
    if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
    else (globalThis as Record<string, unknown>)[key] = value;
  }
});

function ModeProbe() {
  return <span>{useInternalAdmissionMode() ?? "unknown"}</span>;
}

describe("useInternalAdmissionMode", () => {
  test("stays closed after a failed request, then recovers instead of hiding signup for good", async () => {
    const getMode = spyOn(authApi, "getAdmissionModeApi")
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValue("public");
    const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
    const container = window.document.getElementById("root") as unknown as HTMLElement;
    root = createRoot(container);

    await act(async () => {
      root?.render(<ModeProbe />);
      await Promise.resolve();
    });
    expect(container.textContent).toBe("unknown");

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_100));
    });
    expect(getMode).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe("public");
  });

  // The app opens on "/", whose shell asks for the policy while the session check runs. The
  // sign-in page mounts after that check, so the shared answer can land between its first
  // render and its effect. It must still get the answer, or "Create account" never shows.
  test("a screen whose effect runs after the shared answer landed still gets it", async () => {
    let answer: (mode: "public") => void = () => undefined;
    const getMode = spyOn(authApi, "getAdmissionModeApi").mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    // A fresh module, so the answer the test above cached is not already there.
    const fresh = await import("../internal-admission?late-mount");
    const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    // Real scheduling, not act(): the answer must land in the gap between commit and effects.
    Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: false });
    const container = window.document.getElementById("root") as unknown as HTMLElement;
    root = createRoot(container);

    function Probe() {
      return <span>{fresh.useInternalAdmissionMode() ?? "unknown"} </span>;
    }
    function AnswerLandsDuringCommit() {
      useLayoutEffect(() => answer("public"), []);
      return null;
    }

    root.render(<Probe key="shell" />);
    const deadline = Date.now() + 1_000;
    while (getMode.mock.calls.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    root.render(
      <>
        <Probe key="shell" />
        <Probe key="sign-in" />
        <AnswerLandsDuringCommit />
      </>,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(getMode).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe("public public ");
  });
});
