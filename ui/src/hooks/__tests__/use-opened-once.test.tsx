import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { useOpenedOnce } from "../use-opened-once";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("useOpenedOnce", () => {
  test("stays false while closed, turns true on the first open and stays true after it closes", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { window, document });
    const seen: boolean[] = [];
    function Probe({ open }: { open: boolean }) {
      seen.push(useOpenedOnce(open));
      return null;
    }
    const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
    await act(async () => root.render(<Probe open={false} />));
    expect(seen.at(-1)).toBe(false);
    await act(async () => root.render(<Probe open />));
    expect(seen.at(-1)).toBe(true);
    await act(async () => root.render(<Probe open={false} />));
    expect(seen.at(-1)).toBe(true);
    await act(async () => root.unmount());
  });
});
