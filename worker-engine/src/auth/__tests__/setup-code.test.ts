import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildSetupUrl,
  generateSetupCode,
  prepareInstallState,
  SETUP_CODE_RELATIVE_PATH,
  SETUP_URL_PREFIX,
  setupCodeMatches,
} from "../setup-code.ts";

const CODE_SHAPE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

let root: string;
let codePath: string;
let printed: string[];
let previousLogDir: string | undefined;

function poolWithUsers(count: () => number) {
  return { query: async () => ({ rows: [{ present: count() > 0 }] }) } as never;
}

function codeFromPrinted(line: string): string {
  return line.slice(line.indexOf("#code=") + "#code=".length);
}

beforeEach(() => {
  root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "setup-code-"));
  codePath = join(root, SETUP_CODE_RELATIVE_PATH);
  printed = [];
  previousLogDir = process.env.LOG_DIR;
  process.env.LOG_DIR = join(root, "logs");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  if (previousLogDir === undefined) delete process.env.LOG_DIR;
  else process.env.LOG_DIR = previousLogDir;
});

describe("setup code", () => {
  test("is 12 Crockford characters in three groups and differs every time", () => {
    const codes = new Set(Array.from({ length: 50 }, generateSetupCode));
    for (const code of codes) expect(code).toMatch(CODE_SHAPE);
    expect(codes.size).toBe(50);
  });

  test("matches regardless of case, spaces and dashes, and refuses anything else", () => {
    expect(setupCodeMatches("AB12-CD34-EF56", "ab12 cd34 ef56")).toBe(true);
    expect(setupCodeMatches("AB12-CD34-EF56", "AB12CD34EF56")).toBe(true);
    expect(setupCodeMatches("AB12-CD34-EF56", "AB12-CD34-EF57")).toBe(false);
    expect(setupCodeMatches("AB12-CD34-EF56", "")).toBe(false);
    expect(setupCodeMatches("AB12-CD34-EF56", undefined)).toBe(false);
    expect(setupCodeMatches("AB12-CD34-EF56", 123)).toBe(false);
  });

  test("the setup URL carries the code in the fragment, never in the path or query", () => {
    const url = new URL(buildSetupUrl("https://studio.example.test", "AB12-CD34-EF56"));
    expect(url.pathname).toBe("/install");
    expect(url.search).toBe("");
    expect(url.hash).toBe("#code=AB12-CD34-EF56");
  });
});

describe("install state", () => {
  test("an empty Studio writes a 0600 code file and prints the setup URL once, never to a log file", async () => {
    const state = await prepareInstallState({
      pool: poolWithUsers(() => 0),
      publicAppUrl: "http://localhost:5173",
      codePath,
      print: (line) => printed.push(line),
    });

    expect(printed).toHaveLength(1);
    expect(printed[0]!.startsWith(`${SETUP_URL_PREFIX}http://localhost:5173/install#code=`)).toBe(true);
    const code = codeFromPrinted(printed[0]!);
    expect(code).toMatch(CODE_SHAPE);
    expect(readFileSync(codePath, "utf8").trim()).toBe(code);
    expect(statSync(codePath).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(codePath)).mode & 0o777).toBe(0o700);
    expect(await state.isRequired()).toBe(true);
    expect(await state.verifySetupCode(code)).toBe(true);

    const logDir = process.env.LOG_DIR!;
    const logged = existsSync(logDir) ? readdirSync(logDir, { recursive: true }).map(String) : [];
    for (const file of logged) expect(readFileSync(join(logDir, file), "utf8")).not.toContain(code);
  });

  test("a restart before install reuses the code and prints the same link, so the owner's link keeps working", async () => {
    const first = await prepareInstallState({
      pool: poolWithUsers(() => 0),
      publicAppUrl: "http://localhost:5173",
      codePath,
      print: (l) => printed.push(l),
    });
    const code = codeFromPrinted(printed[0]!);
    const second = await prepareInstallState({
      pool: poolWithUsers(() => 0),
      publicAppUrl: "http://localhost:5173",
      codePath,
      print: (l) => printed.push(l),
    });

    expect(printed).toHaveLength(2);
    expect(printed[1]).toBe(printed[0]);
    expect(statSync(codePath).mode & 0o777).toBe(0o600);
    expect(await second.verifySetupCode(code)).toBe(true);
    expect(await first.verifySetupCode(code)).toBe(true);
  });

  test("a missing or malformed code file gets a fresh code at boot", async () => {
    mkdirSync(dirname(codePath), { recursive: true });
    writeFileSync(codePath, "not-a-code\n", { mode: 0o644 });
    const state = await prepareInstallState({
      pool: poolWithUsers(() => 0),
      publicAppUrl: "http://localhost:5173",
      codePath,
      print: (l) => printed.push(l),
    });
    const code = codeFromPrinted(printed[0]!);

    expect(code).toMatch(CODE_SHAPE);
    expect(readFileSync(codePath, "utf8").trim()).toBe(code);
    expect(statSync(codePath).mode & 0o777).toBe(0o600);
    expect(await state.verifySetupCode("not-a-code")).toBe(false);
  });

  test("marking installed deletes the code file, so the same code is refused afterwards", async () => {
    const state = await prepareInstallState({
      pool: poolWithUsers(() => 0),
      publicAppUrl: "http://localhost:5173",
      codePath,
      print: (l) => printed.push(l),
    });
    const code = codeFromPrinted(printed[0]!);
    await state.markInstalled();

    expect(existsSync(codePath)).toBe(false);
    expect(await state.verifySetupCode(code)).toBe(false);
    expect(await state.isRequired()).toBe(false);
  });

  test("an account created another way (the CLI) ends install and burns the code", async () => {
    let users = 0;
    const state = await prepareInstallState({
      pool: poolWithUsers(() => users),
      publicAppUrl: "http://localhost:5173",
      codePath,
      print: (l) => printed.push(l),
    });
    users = 1;

    expect(await state.isRequired()).toBe(false);
    expect(existsSync(codePath)).toBe(false);
  });

  test("a Studio that boots with users (Production) prints nothing, writes nothing and removes a stale file", async () => {
    writeFileSync(join(root, "stale"), "");
    await prepareInstallState({
      pool: poolWithUsers(() => 0),
      publicAppUrl: "http://localhost:5173",
      codePath,
      print: () => {},
    });
    const state = await prepareInstallState({
      pool: poolWithUsers(() => 3),
      publicAppUrl: "https://studio.example.test",
      codePath,
      print: (l) => printed.push(l),
    });

    expect(printed).toHaveLength(0);
    expect(existsSync(codePath)).toBe(false);
    expect(await state.isRequired()).toBe(false);
    expect(await state.verifySetupCode("AB12-CD34-EF56")).toBe(false);
  });
});
