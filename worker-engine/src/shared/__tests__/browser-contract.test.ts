import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BROWSER_HOST_PROTOCOL,
  BROWSER_STREAM_BUDGETS,
  BROWSER_TAB_LINK_SCHEME,
  BROWSER_TABS_CHANGED_EVENT,
  browserTabPath,
  decodeBrowserFrame,
  encodeBrowserFrame,
  isAgentOpenableUrl,
  parseBrowserTabLink,
  parseBrowserTabPath,
} from "../browser-contract.ts";

const PROJECT = "0b9c6b2e-3a4d-4f5e-8a6b-7c8d9e0f1a2b";
const TAB = "5f1e2d3c-4b5a-4968-8776-655443322110";

/** Everything after the file's leading doc comment. */
function bodyOf(path: string): string {
  const text = readFileSync(path, "utf8");
  return text.slice(text.indexOf("*/") + 2);
}

describe("browser contract", () => {
  test("the app's copy is identical to the worker's", () => {
    const root = join(import.meta.dir, "../../../..");
    expect(bodyOf(join(root, "ui/src/lib/browser-contract.ts"))).toBe(
      bodyOf(join(root, "worker-engine/src/shared/browser-contract.ts")),
    );
  });

  test("both viewer kinds are budgeted above 60 fps and hosts restart on the bump", () => {
    expect(BROWSER_STREAM_BUDGETS.desktop.maxFps).toBe(72);
    expect(BROWSER_STREAM_BUDGETS.phone.maxFps).toBe(72);
    expect(BROWSER_HOST_PROTOCOL).toBe(3);
  });

  test("pins the wire-visible names", () => {
    expect(BROWSER_TAB_LINK_SCHEME).toBe("browser-tab:");
    expect(BROWSER_TABS_CHANGED_EVENT).toBe("browser_tabs_changed");
  });

  test("a tab path round-trips and rejects anything else", () => {
    const path = browserTabPath(PROJECT, TAB);
    expect(path).toBe(`/projects/${PROJECT}/browser/${TAB}`);
    expect(parseBrowserTabPath(path)).toEqual({ projectId: PROJECT, tabId: TAB });
    expect(parseBrowserTabPath(`${path}/x`)).toBeNull();
    expect(parseBrowserTabPath(`/projects/${PROJECT}/browser/not-a-uuid`)).toBeNull();
    expect(parseBrowserTabPath(`/projects/${PROJECT}/files/${TAB}`)).toBeNull();
  });

  test("a tab link names one tab id", () => {
    expect(parseBrowserTabLink(`browser-tab:${TAB}`)).toBe(TAB);
    expect(parseBrowserTabLink(`browser-tab:${TAB}x`)).toBeNull();
    expect(parseBrowserTabLink(`https://example.com`)).toBeNull();
  });

  test("the agent may open only web pages", () => {
    expect(isAgentOpenableUrl("https://example.com/a?b=c")).toBe(true);
    expect(isAgentOpenableUrl("http://localhost:3000")).toBe(true);
    expect(isAgentOpenableUrl("about:blank")).toBe(true);
    for (const bad of [
      "javascript:alert(document.cookie)",
      "data:text/html,<script>1</script>",
      "file:///tmp/awesomic-browser/b-1/profile/Cookies",
      "chrome://settings",
      "https://user:pass@example.com",
      "not a url",
    ]) {
      expect(isAgentOpenableUrl(bad)).toBe(false);
    }
  });

  test("a frame survives encode and decode", () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const decoded = decodeBrowserFrame(
      encodeBrowserFrame({ seq: 7, width: 1280, height: 800, ts: 1_761_000_000_123.5 }, jpeg),
    );
    expect(decoded?.header).toEqual({ seq: 7, width: 1280, height: 800, ts: 1_761_000_000_123.5 });
    expect(Array.from(decoded?.jpeg ?? [])).toEqual([0xff, 0xd8, 0xff, 0xd9]);
    expect(decodeBrowserFrame(new Uint8Array(16))).toBeNull();
  });
});
