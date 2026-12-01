import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { parsePublicAppUrl } from "../config.ts";

/**
 * scripts/public-app-url.sh decides whether the PUBLIC_APP_URL sitting in a
 * freshly copied worker-engine/.env belongs to THIS workspace. This file proves
 * the verdicts, and — more importantly — that the shell copy of the validation
 * rule still agrees with parsePublicAppUrl, which is the only authority on what
 * the worker will actually boot on.
 *
 * The drift this guards against is asymmetric and both directions are bad:
 * a shell rule stricter than the worker rewrites values the worker was happy
 * with; a shell rule looser than the worker leaves a workspace unable to start.
 */

const CLASSIFIER = resolve(import.meta.dir, "../../../../scripts/public-app-url.sh");

/** This workspace's UI port in every case below. */
const UI_PORT = "5248";
/** The port the value was copied from. */
const FOREIGN_PORT = "5229";

async function classify(url: string, uiPort: string = UI_PORT): Promise<string> {
  const child = Bun.spawn(["bash", CLASSIFIER, "--classify", url, uiPort], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`classifier exited ${exitCode}: ${stderr}`);
  return stdout.trim();
}

describe("classifying a PUBLIC_APP_URL against this workspace", () => {

  test("a loopback origin on another workspace's port is disproved by the port", async () => {
    expect(await classify(`http://localhost:${FOREIGN_PORT}`)).toBe(`foreign-port:${FOREIGN_PORT}`);
    expect(await classify(`http://127.0.0.1:${FOREIGN_PORT}`)).toBe(`foreign-port:${FOREIGN_PORT}`);
    // No port is port 80, which is nobody's Vite server.
    expect(await classify("http://localhost")).toBe("foreign-port:80");
  });

  test("this workspace's own origin is kept", async () => {
    expect(await classify(`http://localhost:${UI_PORT}`)).toBe("own");
    expect(await classify(`http://127.0.0.1:${UI_PORT}`)).toBe("own");
    expect(await classify(`http://[::1]:${UI_PORT}`)).toBe("own");
    // A trailing slash is the origin's own path, not a path component.
    expect(await classify(`http://localhost:${UI_PORT}/`)).toBe("own");
  });

  test("an https origin is kept: it boots and nothing here disproves it", async () => {
    // configure-web-push-env.ts writes exactly this, and it is shared by design.
    expect(await classify("https://studio.localhost")).toBe("unverified");
    expect(await classify("https://studio.example.test")).toBe("unverified");
    // https on a foreign port still is not disproved — only http carries the
    // port comparison, because an https origin is never a Vite dev server.
    expect(await classify(`https://studio.localhost:${FOREIGN_PORT}`)).toBe("unverified");
  });

  test("an absent value is not a correction target", async () => {
    expect(await classify("")).toBe("empty");
    expect(await classify("   ")).toBe("empty");
  });

  test("dotenv quotes are syntax, not part of the URL", async () => {
    // The bug #1771 had to fix separately: reading the quote as part of the host
    // downgraded a provably wrong value to an unprovable one.
    expect(await classify(`"http://studio.localhost:${FOREIGN_PORT}"`)).toBe("boot-blocked");
    expect(await classify(`'http://localhost:${UI_PORT}'`)).toBe("own");
  });

  test("a value the worker cannot parse is disproved rather than kept", async () => {
    expect(await classify("studio.localhost:5229")).toBe("boot-blocked");
    expect(await classify("ftp://studio.localhost")).toBe("boot-blocked");
    expect(await classify("http://")).toBe("boot-blocked");
    expect(await classify(`http://localhost:${UI_PORT}/app`)).toBe("boot-blocked");
    expect(await classify(`http://localhost:${UI_PORT}?a=1`)).toBe("boot-blocked");
    expect(await classify(`http://localhost:${UI_PORT}#x`)).toBe("boot-blocked");
    expect(await classify(`http://user:pw@localhost:${UI_PORT}`)).toBe("boot-blocked");
    expect(await classify(`http://localhost:${UI_PORT}x`)).toBe("boot-blocked");
  });

  test("a non-numeric workspace port yields no verdict instead of a wrong one", async () => {
    expect(await classify(`http://localhost:${UI_PORT}`, "")).toBe("unverified");
  });
});

/**
 * Every candidate the suite above classifies, run through both rule sets. The
 * shell script must call a value boot-blocked exactly when parsePublicAppUrl
 * throws on it.
 */
describe("the shell rule agrees with parsePublicAppUrl", () => {
  const candidates = [
    `http://studio.localhost:${FOREIGN_PORT}`,
    `http://studio.localhost:${UI_PORT}`,
    "http://studio.localhost",
    `http://localhost:${FOREIGN_PORT}`,
    `http://localhost:${UI_PORT}`,
    `http://127.0.0.1:${UI_PORT}`,
    `http://[::1]:${UI_PORT}`,
    `http://localhost:${UI_PORT}/`,
    "http://localhost",
    "https://studio.localhost",
    "https://studio.example.test",
    `https://studio.localhost:${FOREIGN_PORT}`,
    "https://localhost",
    "studio.localhost:5229",
    "ftp://studio.localhost",
    "http://",
    "not a url",
    `http://localhost:${UI_PORT}/app`,
    `http://localhost:${UI_PORT}?a=1`,
    `http://localhost:${UI_PORT}#x`,
    `http://user:pw@localhost:${UI_PORT}`,
    `http://localhost:${UI_PORT}x`,
    "http://0.0.0.0:5248",
    "http://[::1]",
  ];

  function workerAccepts(value: string): boolean {
    try {
      parsePublicAppUrl(value);
      return true;
    } catch {
      return false;
    }
  }

  for (const candidate of candidates) {
    test(`${candidate || "<empty>"}`, async () => {
      const verdict = await classify(candidate);
      expect({ candidate, bootBlocked: verdict === "boot-blocked" }).toEqual({
        candidate,
        bootBlocked: !workerAccepts(candidate),
      });
    });
  }

  test("the replacement setup writes is one the worker accepts", () => {
    expect(parsePublicAppUrl(`http://localhost:${UI_PORT}`)).toBe(`http://localhost:${UI_PORT}`);
  });
});
