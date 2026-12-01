import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const authApi = await import("../../api/auth");
const { AccountDeletionStatusPage } = await import("../AccountDeletionStatusPage");

let root: Root | null = null;

function setupDom(schedule?: (callback: () => void) => number): HTMLElement {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  if (schedule) {
    const clock = window as unknown as {
      setTimeout(callback: () => void, delay?: number): number;
      clearTimeout(timer?: number): void;
    };
    clock.setTimeout = (callback) => schedule(callback);
    clock.clearTimeout = () => {};
  }
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return container as unknown as HTMLElement;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  mock.restore();
});

describe("AccountDeletionStatusPage", () => {
  it("shows terminal completion only after the receipt status reports complete", async () => {
    const status = spyOn(authApi, "getAccountDeletionStatusApi").mockResolvedValue({ status: "complete" });
    const container = setupDom();
    await act(async () => {
      root?.render(<AccountDeletionStatusPage />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(status).toHaveBeenCalledTimes(1);
    expect(container.querySelector("h1")?.textContent).toBe("Account deleted");
    expect(container.textContent).toContain("Former teammate");
    expect(container.querySelector('a[href="/login"]')).not.toBeNull();
    expect(container.textContent).not.toContain("receipt");
  });

  it("keeps an honest in-progress state on a network failure", async () => {
    spyOn(authApi, "getAccountDeletionStatusApi").mockRejectedValue(new Error("offline"));
    const container = setupDom();
    await act(async () => {
      root?.render(<AccountDeletionStatusPage />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector("h1")?.textContent).toBe("Deletion in progress");
    expect(container.querySelector('[role="status"]')?.textContent).toContain("does not mean deletion is complete");
    expect(container.textContent).not.toContain("Account deleted");
  });

  it("keeps polling ambiguous not-started receipts before showing a recoverable status", async () => {
    const status = spyOn(authApi, "getAccountDeletionStatusApi").mockResolvedValue({ status: "not_started" });
    const scheduled: Array<() => void> = [];
    const container = setupDom((callback) => {
      scheduled.push(callback);
      return scheduled.length;
    });
    await act(async () => {
      root?.render(<AccountDeletionStatusPage />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector("h1")?.textContent).toBe("Checking deletion status");
    expect(container.textContent).not.toContain("Deletion not started");
    expect(container.querySelector('a[href="/login"]')).toBeNull();

    for (let poll = 1; poll < 12; poll += 1) {
      const callback = scheduled.shift();
      if (!callback) throw new Error("missing scheduled status poll");
      await act(async () => {
        callback();
        await Promise.resolve();
        await Promise.resolve();
      });
    }

    expect(status).toHaveBeenCalledTimes(12);
    expect(scheduled).toHaveLength(0);
    expect(container.querySelector("h1")?.textContent).toBe("Deletion status unavailable");
    expect(container.textContent).toContain("Refresh this page to check again");
    expect(container.textContent).toContain("contact Awesomic support");
    expect(container.querySelector('a[href="/login"]')).toBeNull();
  });
});
