import { afterEach, describe, expect, test } from "bun:test";
import { BROWSER_HOST_ENTRY_PATH, buildBrowserHostBundle, resetBrowserHostBundleForTests } from "../host-bundle.ts";

afterEach(() => resetBrowserHostBundleForTests());

describe("buildBrowserHostBundle", () => {
  test("bundles the host entry once per process and versions it by content", async () => {
    const entries: string[] = [];
    const bundler = async (entry: string) => {
      entries.push(entry);
      return new TextEncoder().encode("console.log('host')");
    };
    const first = await buildBrowserHostBundle(bundler);
    const second = await buildBrowserHostBundle(bundler);
    expect(second).toBe(first);
    expect(entries).toEqual([BROWSER_HOST_ENTRY_PATH]);
    expect(BROWSER_HOST_ENTRY_PATH.endsWith("/src/browser-host/main.ts")).toBe(true);
    expect(first.version).toMatch(/^[0-9a-f]{16}$/);
    expect(first.sha256.startsWith(first.version)).toBe(true);
  });

  test("a failed build is retried on the next call", async () => {
    let attempts = 0;
    const bundler = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("syntax error");
      return new Uint8Array([1, 2, 3]);
    };
    await expect(buildBrowserHostBundle(bundler)).rejects.toThrow("syntax error");
    await expect(buildBrowserHostBundle(bundler)).resolves.toMatchObject({ code: new Uint8Array([1, 2, 3]) });
    expect(attempts).toBe(2);
  });
});
