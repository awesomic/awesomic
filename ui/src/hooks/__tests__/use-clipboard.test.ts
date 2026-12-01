import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { CopyOutcome } from "@/lib/clipboard";
import { useClipboard } from "../use-clipboard";

const originals = {
  window: Object.getOwnPropertyDescriptor(globalThis, "window"),
  document: Object.getOwnPropertyDescriptor(globalThis, "document"),
  navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  IS_REACT_ACT_ENVIRONMENT: Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT"),
};

afterEach(() => {
  for (const [key, descriptor] of Object.entries(originals)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

/** A browser page whose clipboard API either works or is refused, with no execCommand fallback. */
function installPage(clipboard: "works" | "refused") {
  const { window, document } = parseHTML(
    '<!doctype html><html><body><code id="value">awsk_secret</code><div id="root"></div></body></html>',
  );
  const written: string[] = [];
  const addRange = mock(() => undefined);
  const removeAllRanges = mock(() => undefined);
  const selectNodeContents = mock(() => undefined);
  Object.assign(document, { createRange: () => ({ selectNodeContents }) });
  Object.assign(window, { getSelection: () => ({ addRange, removeAllRanges }) });
  for (const [key, value] of Object.entries({
    IS_REACT_ACT_ENVIRONMENT: true,
    window,
    document,
    navigator: {
      clipboard: {
        writeText: async (text: string) => {
          if (clipboard === "refused") throw new DOMException("Write permission denied.", "NotAllowedError");
          written.push(text);
        },
      },
    },
  })) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  return { document, written, selectNodeContents, addRange };
}

async function copyWithHook(target: HTMLElement | null) {
  let latest: ReturnType<typeof useClipboard> | null = null;
  function Probe() {
    latest = useClipboard();
    return null;
  }
  const root = createRoot(document.getElementById("root") as HTMLElement);
  await act(async () => root.render(createElement(Probe)));
  let outcome: CopyOutcome | undefined;
  await act(async () => {
    outcome = await latest?.copy("awsk_secret", target);
  });
  const state = { outcome, copied: latest?.copied, manualCopy: latest?.manualCopy };
  await act(async () => root.unmount());
  return state;
}

describe("useClipboard", () => {
  it("reports Copied when the clipboard takes the value", async () => {
    const page = installPage("works");

    const state = await copyWithHook(page.document.getElementById("value") as unknown as HTMLElement);

    expect(state).toMatchObject({ outcome: "copied", copied: true, manualCopy: false });
    expect(page.written).toEqual(["awsk_secret"]);
    expect(page.selectNodeContents).not.toHaveBeenCalled();
  });

  it("when every copy path fails, flags manual copy and leaves the visible value selected", async () => {
    const page = installPage("refused");
    const target = page.document.getElementById("value") as unknown as HTMLElement;

    const state = await copyWithHook(target);

    expect(state).toMatchObject({ outcome: "failed", copied: false, manualCopy: true });
    expect(page.selectNodeContents).toHaveBeenCalledWith(target);
    expect(page.addRange).toHaveBeenCalledTimes(1);
  });
});
