/**
 * First-run install state and its one-time setup code.
 *
 * A Studio needs installing while its `users` table is empty. Only then, at
 * worker boot, a fresh 60-bit code is written to a 0600 file in the worker's
 * data volume — outside every project root — and printed once to stdout as
 * `AWESOMIC_SETUP_URL=<PUBLIC_APP_URL>/install#code=…`. The code rides in the
 * URL fragment, so no proxy or access log ever sees it, and it never goes
 * through the logger, so it never reaches a log file. The file is its only
 * copy: `POST /auth/install` compares against it in constant time and deletes
 * it once the first admin exists. A restart before install reuses the code in
 * the file and prints the same link again, so a link the owner already has
 * keeps working until it is claimed; only a missing or malformed file gets a
 * new code.
 *
 * A worker that boots with users (Production, every installed Studio) never
 * arms this state, writes no file and reports `install_required: false`.
 */

import { timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("install");

/** Crockford base32: no I, L, O or U, so a code survives being read aloud or retyped. */
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_GROUPS = 3;
const CODE_GROUP_LENGTH = 4;

/** Where the code lives, relative to the worker's working directory (the data volume). */
export const SETUP_CODE_RELATIVE_PATH = `${ARTIFACT_PATHS.ROOT_DIR}/install/setup-code`;

/** The stdout line `./awesomic setup` and the self-hosting docs refer to. */
export const SETUP_URL_PREFIX = "AWESOMIC_SETUP_URL=";

/** The shape `generateSetupCode` writes; anything else in the file is replaced at boot. */
const CODE_SHAPE = new RegExp(
  `^[${CODE_ALPHABET}]{${CODE_GROUP_LENGTH}}(-[${CODE_ALPHABET}]{${CODE_GROUP_LENGTH}}){${CODE_GROUPS - 1}}$`,
);

/** 12 Crockford characters as `XXXX-XXXX-XXXX` = 60 random bits (256 is a multiple of 32, so no bias). */
export function generateSetupCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_GROUPS * CODE_GROUP_LENGTH));
  const chars = Array.from(bytes, (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]);
  return Array.from({ length: CODE_GROUPS }, (_, i) =>
    chars.slice(i * CODE_GROUP_LENGTH, (i + 1) * CODE_GROUP_LENGTH).join(""),
  ).join("-");
}

function canonical(code: string): Buffer {
  return Buffer.from(code.replace(/[\s-]/g, "").toUpperCase(), "utf8");
}

/** Constant-time comparison; case, spaces and dashes in the typed code do not matter. */
export function setupCodeMatches(expected: string, given: unknown): boolean {
  if (typeof given !== "string" || given.length > 64) return false;
  const a = canonical(expected);
  const b = canonical(given);
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

export function buildSetupUrl(publicAppUrl: string, code: string): string {
  return `${new URL("/install", publicAppUrl).toString()}#code=${code}`;
}

export interface InstallState {
  /** True only while this boot armed install and the users table is still empty. */
  isRequired(): Promise<boolean>;
  /** Compares against the code file; false when there is no file (never armed, or already used). */
  verifySetupCode(code: unknown): Promise<boolean>;
  /** Burns the code: deletes its file and disarms the state for this process. */
  markInstalled(): Promise<void>;
}

async function usersExist(pool: Pick<PgPool, "query">): Promise<boolean> {
  const result = await pool.query<{ present: boolean }>(`SELECT EXISTS (SELECT 1 FROM users) AS present`);
  return result.rows[0]?.present === true;
}

/** The code a previous boot wrote, or null when there is no file or it does not hold a whole code. */
async function readStoredSetupCode(codePath: string): Promise<string | null> {
  const stored = await readFile(codePath, "utf8").catch(() => null);
  const code = stored?.trim() ?? "";
  return CODE_SHAPE.test(code) ? code : null;
}

/**
 * Boot step: arm install only when the users table is empty, reusing the code a previous boot
 * wrote (so the printed link survives restarts until claimed) or writing a new one.
 */
export async function prepareInstallState(input: {
  pool: Pick<PgPool, "query">;
  publicAppUrl: string;
  codePath?: string;
  print?: (line: string) => void;
}): Promise<InstallState> {
  const codePath = input.codePath ?? resolve(process.cwd(), SETUP_CODE_RELATIVE_PATH);
  const print = input.print ?? ((line: string) => process.stdout.write(`${line}\n`));
  let armed = !(await usersExist(input.pool));

  async function burn(): Promise<void> {
    armed = false;
    await rm(codePath, { force: true });
  }

  if (armed) {
    let code = await readStoredSetupCode(codePath);
    if (code) {
      await chmod(codePath, 0o600);
    } else {
      code = generateSetupCode();
      await mkdir(dirname(codePath), { recursive: true, mode: 0o700 });
      await writeFile(codePath, `${code}\n`, { mode: 0o600 });
      await chmod(codePath, 0o600); // an older file keeps its old mode on overwrite
    }
    print(`${SETUP_URL_PREFIX}${buildSetupUrl(input.publicAppUrl, code)}`);
    log.info("Studio is not installed yet: the one-time setup link was printed to the worker's stdout");
  } else {
    await burn();
  }

  return {
    async isRequired() {
      if (!armed) return false;
      if (await usersExist(input.pool)) {
        await burn();
        return false;
      }
      return true;
    },
    async verifySetupCode(code) {
      if (!armed) return false;
      const expected = await readFile(codePath, "utf8").catch(() => null);
      return expected !== null && setupCodeMatches(expected.trim(), code);
    },
    markInstalled: burn,
  };
}
