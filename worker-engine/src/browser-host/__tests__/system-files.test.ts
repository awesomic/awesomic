import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHROME_MANAGED_POLICY, CHROME_POLICY_FILES, writeChromePolicy, writeRootFile } from "../system-files.ts";

describe("Chrome managed policy", () => {
  test("is written for Chrome for Testing and branded Chrome alike", () => {
    const written: Array<[string, string]> = [];
    writeChromePolicy((path, text) => written.push([path, text]));
    expect(written.map(([path]) => path)).toEqual([...CHROME_POLICY_FILES]);
    expect(CHROME_POLICY_FILES[0]).toStartWith("/etc/opt/chrome_for_testing/policies/managed/");
    for (const [, text] of written) expect(JSON.parse(text)).toEqual(CHROME_MANAGED_POLICY);
  });

  test("never disables DevTools availability, which would lock the host's own CDP pipe out of every tab", () => {
    expect(CHROME_MANAGED_POLICY).not.toHaveProperty("DeveloperToolsAvailability");
    expect(CHROME_MANAGED_POLICY).not.toHaveProperty("RemoteDebuggingAllowed");
  });

  test("locks out DevTools, browser pages, local files, downloads, sign-in and saved secrets", () => {
    expect(CHROME_MANAGED_POLICY).toMatchObject({
      DownloadRestrictions: 3,
      BrowserSignin: 0,
      SyncDisabled: true,
      PasswordManagerEnabled: false,
      AutofillCreditCardEnabled: false,
    });
    for (const pattern of ["chrome://*", "devtools://*", "file://*", "chrome-extension://*", "view-source:*"]) {
      expect(CHROME_MANAGED_POLICY.URLBlocklist as readonly string[]).toContain(pattern);
    }
  });
});

describe("root-owned system files", () => {
  test("are written 0644 through a fresh temporary file", () => {
    const dir = mkdtempSync(join(tmpdir(), "bh-sys-"));
    const path = join(dir, "nested/file.json");
    writeRootFile(path, "one");
    writeRootFile(path, "two");
    expect(readFileSync(path, "utf8")).toBe("two");
    expect(statSync(path).mode & 0o777).toBe(0o644);
  });

  test("a planted temporary entry is refused, never written through", () => {
    const dir = mkdtempSync(join(tmpdir(), "bh-sys-"));
    const target = join(dir, "target");
    writeFileSync(target, "untouched");
    const path = join(dir, "file.json");
    symlinkSync(target, `${path}.${process.pid}.tmp`);
    expect(() => writeRootFile(path, "evil")).toThrow();
    expect(readFileSync(target, "utf8")).toBe("untouched");
  });
});
