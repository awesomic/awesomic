import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { consumeSigninCode, issueSigninCode, SIGNIN_CODE_RELATIVE_PATH, SIGNIN_CODE_TTL_MS } from "../signin-code.ts";

const CODE_SHAPE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
const ISSUED_AT = Date.parse("2026-12-02T10:00:00Z");

let root: string;
let codePath: string;

beforeEach(() => {
  root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "signin-code-"));
  codePath = join(root, SIGNIN_CODE_RELATIVE_PATH);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const at = (ms: number) => () => ms;
const fileOf = (code: string) =>
  `${codePath}.${createHash("sha256").update(code.replace(/-/g, "").toUpperCase()).digest("hex")}`;
const issuedFiles = () => readdirSync(dirname(codePath)).filter((name) => name.startsWith("signin-code."));

describe("sign-in code", () => {
  test("is written next to the setup code, 0600, in the setup code's shape, never in plain text", async () => {
    const code = await issueSigninCode({ codePath, now: at(ISSUED_AT) });

    expect(code).toMatch(CODE_SHAPE);
    expect(SIGNIN_CODE_RELATIVE_PATH).toBe("artifacts/install/signin-code");
    expect(statSync(fileOf(code)).mode & 0o777).toBe(0o600);
    expect(readFileSync(fileOf(code), "utf8")).toBe(`${ISSUED_AT}\n`);
    expect(issuedFiles().join(" ")).not.toContain(code.replace(/-/g, ""));
  });

  test("signs in once: the right code is burned on success", async () => {
    const code = await issueSigninCode({ codePath, now: at(ISSUED_AT) });

    expect(await consumeSigninCode(code.toLowerCase(), { codePath, now: at(ISSUED_AT + 1000) })).toBe(true);
    expect(issuedFiles()).toEqual([]);
    expect(await consumeSigninCode(code, { codePath, now: at(ISSUED_AT + 2000) })).toBe(false);
  });

  test("a wrong guess fails and leaves the owner's code working", async () => {
    const code = await issueSigninCode({ codePath, now: at(ISSUED_AT) });

    for (const guess of ["AAAA-BBBB-CCCC", "", "  --  ", undefined, 123, "x".repeat(100)]) {
      expect(await consumeSigninCode(guess, { codePath, now: at(ISSUED_AT) })).toBe(false);
    }
    expect(await consumeSigninCode(code, { codePath, now: at(ISSUED_AT) })).toBe(true);
  });

  test("works for ten minutes, then expires", async () => {
    const code = await issueSigninCode({ codePath, now: at(ISSUED_AT) });
    expect(await consumeSigninCode(code, { codePath, now: at(ISSUED_AT + SIGNIN_CODE_TTL_MS + 1) })).toBe(false);

    const fresh = await issueSigninCode({ codePath, now: at(ISSUED_AT) });
    expect(await consumeSigninCode(fresh, { codePath, now: at(ISSUED_AT + SIGNIN_CODE_TTL_MS) })).toBe(true);
  });

  test("a newer code replaces the older one", async () => {
    const older = await issueSigninCode({ codePath, now: at(ISSUED_AT) });
    const newer = await issueSigninCode({ codePath, now: at(ISSUED_AT + 1) });

    expect(issuedFiles()).toHaveLength(1);
    expect(await consumeSigninCode(older, { codePath, now: at(ISSUED_AT + 2) })).toBe(false);
    expect(await consumeSigninCode(newer, { codePath, now: at(ISSUED_AT + 2) })).toBe(true);
  });

  test("two concurrent right answers sign in only once", async () => {
    const code = await issueSigninCode({ codePath, now: at(ISSUED_AT) });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => consumeSigninCode(code, { codePath, now: at(ISSUED_AT) })),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test("a code reissued while an old one is being used can never be claimed by the old code", async () => {
    // The review's interleaving: A is consumed, `./awesomic open` writes B, a second request still
    // holding A must neither sign in nor destroy B.
    const a = await issueSigninCode({ codePath, now: at(ISSUED_AT) });
    expect(await consumeSigninCode(a, { codePath, now: at(ISSUED_AT) })).toBe(true);
    const b = await issueSigninCode({ codePath, now: at(ISSUED_AT + 1) });
    expect(await consumeSigninCode(a, { codePath, now: at(ISSUED_AT + 2) })).toBe(false);
    expect(await consumeSigninCode(b, { codePath, now: at(ISSUED_AT + 3) })).toBe(true);
  });

  test("overlapping issues leave exactly one live code, and each run's link is either it or refused", async () => {
    for (let round = 0; round < 20; round += 1) {
      const codes = await Promise.all([
        issueSigninCode({ codePath, now: at(ISSUED_AT) }),
        issueSigninCode({ codePath, now: at(ISSUED_AT) }),
        issueSigninCode({ codePath, now: at(ISSUED_AT) }),
      ]);
      expect(issuedFiles()).toHaveLength(1);
      const valid = await Promise.all(codes.map((code) => consumeSigninCode(code, { codePath, now: at(ISSUED_AT) })));
      expect(valid.filter(Boolean)).toHaveLength(1);
    }
  });

  test("a live lock makes the next issue wait until it is released", async () => {
    const lock = `${codePath}-issue.lock`;
    await issueSigninCode({ codePath, now: at(ISSUED_AT) });
    writeFileSync(lock, `${Date.now()} someone-else\n`);
    let done = false;
    const pending = issueSigninCode({ codePath, now: at(ISSUED_AT) }).then((code) => {
      done = true;
      return code;
    });
    await Bun.sleep(150);
    expect(done).toBe(false);
    rmSync(lock);
    const code = await pending;
    expect(await consumeSigninCode(code, { codePath, now: at(ISSUED_AT) })).toBe(true);
  });

  test("an empty lock (a holder mid-write) is never taken over; it times out instead", async () => {
    const lock = `${codePath}-issue.lock`;
    await issueSigninCode({ codePath, now: at(ISSUED_AT) });
    writeFileSync(lock, "");
    await expect(issueSigninCode({ codePath, lockWaitMs: 100 })).rejects.toThrow("still running");
    expect(readFileSync(lock, "utf8")).toBe("");
  });

  test("a lock left by a crashed run is taken over once stale, and released after", async () => {
    const lock = `${codePath}-issue.lock`;
    await issueSigninCode({ codePath, now: at(ISSUED_AT) });
    writeFileSync(lock, `${Date.now() - 60_000} crashed-run\n`);
    const code = await issueSigninCode({ codePath, now: at(ISSUED_AT) });
    expect(await consumeSigninCode(code, { codePath, now: at(ISSUED_AT) })).toBe(true);
    expect(readdirSync(dirname(codePath)).filter((name) => name.startsWith("signin-code-issue"))).toEqual([]);
  });

  test("separate processes issuing at once leave exactly one live code, one of theirs", async () => {
    const module = join(import.meta.dir, "..", "signin-code.ts");
    const script = `import { issueSigninCode } from ${JSON.stringify(module)};
      for (let i = 0; i < 15; i += 1) console.log(await issueSigninCode({ codePath: ${JSON.stringify(codePath)} }));`;
    const runs = Array.from({ length: 4 }, () =>
      Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" }),
    );
    const outputs = await Promise.all(runs.map((run) => new Response(run.stdout).text()));
    expect(await Promise.all(runs.map((run) => run.exited))).toEqual([0, 0, 0, 0]);
    const printed = outputs.flatMap((out) => out.trim().split("\n"));
    expect(printed).toHaveLength(60);
    expect(issuedFiles()).toHaveLength(1);
    const live = await Promise.all(printed.map((code) => consumeSigninCode(code, { codePath })));
    expect(live.filter(Boolean)).toHaveLength(1);
  });

  test("no file or a malformed file never matches", async () => {
    expect(await consumeSigninCode("AB12-CD34-EF56", { codePath })).toBe(false);
    await issueSigninCode({ codePath, now: at(ISSUED_AT) });
    writeFileSync(fileOf("AB12-CD34-EF56"), "not-a-time\n");
    expect(await consumeSigninCode("AB12-CD34-EF56", { codePath, now: at(ISSUED_AT) })).toBe(false);
  });
});
