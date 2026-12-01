import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { ProviderDeviceFlow } from "../../../api/provider-subscriptions";
import {
  CODEX_APPROVAL_POPUP_FEATURES,
  CODEX_APPROVAL_POPUP_NAME,
  CodexDeviceStep,
  launchCodexApproval,
} from "../ProviderSubscriptionCodexDialog";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DOM_GLOBALS = ["document", "window", "navigator", "HTMLElement", "SVGElement"] as const;
const initialDomGlobals = new Map(DOM_GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));

afterEach(() => {
  for (const key of DOM_GLOBALS) {
    const descriptor = initialDomGlobals.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const FLOW: ProviderDeviceFlow = {
  flowId: "00000000-0000-4000-8000-000000000001",
  provider: "codex",
  status: "pending",
  verificationUrl: "https://auth.openai.com/device",
  userCode: "ABCD-EFGH",
  expiresAt: Date.now() + 60_000,
  pollIntervalMs: 1_000,
  errorCode: null,
};

describe("Codex approval launch", () => {
  test("uses the desktop system browser before considering an in-app popup", () => {
    const calls: string[] = [];
    const opened = launchCodexApproval(
      { preventDefault: () => calls.push("prevent") },
      FLOW.verificationUrl,
      FLOW.userCode,
      {
        openExternal: (url) => {
          calls.push(`external:${url}`);
          return true;
        },
        open: () => {
          calls.push("popup");
          return null;
        },
        copy: async (value) => {
          calls.push(`copy:${value}`);
        },
        copied: () => calls.push("copied"),
        copyFailed: () => calls.push("copy-failed"),
      },
    );

    expect(opened).toBeTrue();
    expect(calls).toEqual([`external:${FLOW.verificationUrl}`, "prevent", `copy:${FLOW.userCode}`]);
  });

  test("opens and focuses the named popup synchronously before copying the code", async () => {
    const calls: string[] = [];
    let resolveCopy: (() => void) | undefined;
    const copyPromise = new Promise<void>((resolve) => {
      resolveCopy = resolve;
    });
    const prevented = { value: false };

    const opened = launchCodexApproval(
      {
        preventDefault: () => {
          prevented.value = true;
          calls.push("prevent");
        },
      },
      FLOW.verificationUrl,
      FLOW.userCode,
      {
        open: (url, name, features) => {
          calls.push(`open:${url}:${name}:${features}`);
          return { focus: () => calls.push("focus") };
        },
        copy: (value) => {
          calls.push(`copy:${value}`);
          return copyPromise;
        },
        copied: () => calls.push("copied"),
        copyFailed: () => calls.push("copy-failed"),
      },
    );

    expect(opened).toBe(true);
    expect(prevented.value).toBe(true);
    expect(calls).toEqual([
      `open:${FLOW.verificationUrl}:${CODEX_APPROVAL_POPUP_NAME}:${CODEX_APPROVAL_POPUP_FEATURES}`,
      "prevent",
      "focus",
      `copy:${FLOW.userCode}`,
    ]);
    resolveCopy?.();
    await copyPromise;
    await Promise.resolve();
    expect(calls.at(-1)).toBe("copied");
  });

  test("leaves the native target-blank fallback alive and reports clipboard rejection", async () => {
    const calls: string[] = [];
    const rejection = Promise.reject(new Error("clipboard denied"));
    const opened = launchCodexApproval(
      { preventDefault: () => calls.push("prevent") },
      FLOW.verificationUrl,
      FLOW.userCode,
      {
        open: () => {
          calls.push("open");
          return null;
        },
        copy: () => {
          calls.push("copy");
          return rejection;
        },
        copied: () => calls.push("copied"),
        copyFailed: () => calls.push("copy-failed"),
      },
    );

    expect(opened).toBe(false);
    expect(calls).toEqual(["open", "copy"]);
    await rejection.catch(() => undefined);
    await Promise.resolve();
    expect(calls).toEqual(["open", "copy", "copy-failed"]);
  });

  test("keeps navigation intact when clipboard access throws synchronously", () => {
    const calls: string[] = [];
    expect(() =>
      launchCodexApproval({ preventDefault: () => calls.push("prevent") }, FLOW.verificationUrl, FLOW.userCode, {
        open: () => ({ focus: () => calls.push("focus") }),
        copy: () => {
          calls.push("copy");
          throw new Error("clipboard unavailable");
        },
        copied: () => calls.push("copied"),
        copyFailed: () => calls.push("copy-failed"),
      }),
    ).not.toThrow();
    expect(calls).toEqual(["prevent", "focus", "copy", "copy-failed"]);
  });
});

describe("CodexDeviceStep", () => {
  test("renders the exact verification URL as an accessible QR and explains the copied code", () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      SVGElement: window.SVGElement,
    });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    const root = createRoot(container);
    act(() => {
      root.render(<CodexDeviceStep flow={FLOW} secondsRemaining={60} busy={false} onGenerate={() => {}} />);
    });

    const qr = document.querySelector('[role="img"][aria-label="QR code for OpenAI device sign-in"]');
    expect(qr?.getAttribute("data-qr-value")).toBe(FLOW.verificationUrl);
    expect(qr?.querySelector("svg")).not.toBeNull();
    expect(document.body.textContent).toContain("Step 2 of 3: Open OpenAI and enter the code");
    expect(document.body.textContent).toContain("Step 3 of 3: Return here. Awesomic confirms automatically.");
    expect(document.body.textContent).toContain("The code is copied when you open OpenAI.");
    expect(document.querySelector('a[target="_blank"]')?.getAttribute("href")).toBe(FLOW.verificationUrl);
    expect(document.querySelector('button[aria-label="Copy OpenAI device code"]')).not.toBeNull();

    act(() => root.unmount());
  });

  test("routes the actual sign-in anchor through the desktop bridge without opening an in-app popup", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    const calls: string[] = [];
    (window as unknown as { todesktop: object }).todesktop = {
      contents: {
        openUrlInBrowser: async (url: string) => {
          calls.push(`external:${url}`);
        },
      },
    };
    Object.assign(window, {
      open: () => {
        calls.push("popup");
        return null;
      },
    });
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { href: "http://localhost/settings/agents" },
    });
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      SVGElement: window.SVGElement,
      navigator: {
        clipboard: {
          writeText: async (value: string) => {
            calls.push(`copy:${value}`);
          },
        },
      },
    });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    const root = createRoot(container);
    act(() => {
      root.render(<CodexDeviceStep flow={FLOW} secondsRemaining={60} busy={false} onGenerate={() => {}} />);
    });

    const event = new window.Event("click", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "button", { value: 0 });
    act(() => {
      document.querySelector<HTMLAnchorElement>('a[href="https://auth.openai.com/device"]')?.dispatchEvent(event);
    });
    await Promise.resolve();

    expect(event.defaultPrevented).toBeTrue();
    expect(calls).toEqual([`external:${FLOW.verificationUrl}`, `copy:${FLOW.userCode}`]);
    act(() => root.unmount());
  });
});
