/**
 * One-time sign-in code for an installed Studio, issued from the host shell.
 *
 * `./awesomic open` runs `scripts/create-admin.ts --signin-code` in the worker container: shell
 * access there already means owner authority. It writes a fresh 60-bit code (the setup code's
 * alphabet and shape) with its issue time to a 0600 file next to the setup code, and prints the
 * code once to stdout; the CLI turns it into `<PUBLIC_APP_URL>/install#signin=<code>`, so the code
 * rides in the URL fragment and no proxy or access log sees it. It never goes through the logger.
 *
 * `POST /auth/signin-code` refuses a code older than ten minutes and burns it on success, so a
 * code signs in once. Each code lives in its own file named by the SHA-256 of the code, so
 * consuming is one atomic rename of exactly that code's file: a reissued code can never be the
 * file a stale request renames (#5493 review), and a wrong guess touches nothing. A newer code
 * replaces every older one; issues are serialized, so exactly one code is live afterwards.
 */

import { createHash } from "node:crypto";
import { link, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { generateSetupCode } from "@/auth/setup-code.ts";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";

/** Next to the setup code, relative to the worker's working directory (the data volume). */
export const SIGNIN_CODE_RELATIVE_PATH = `${ARTIFACT_PATHS.ROOT_DIR}/install/signin-code`;

/** How long a sign-in code works after it is issued. */
export const SIGNIN_CODE_TTL_MS = 10 * 60 * 1000;

/** The stdout line of `create-admin.ts --signin-code` that `./awesomic open` reads. */
export const SIGNIN_CODE_PREFIX = "AWESOMIC_SIGNIN_CODE=";

/** Who a sign-in code signs in: the instance's first platform admin (the setup-link owner, or the oldest admin left). */
export const FIRST_PLATFORM_ADMIN_SQL = `SELECT id FROM users
  WHERE role = 'admin' AND disabled = FALSE
  ORDER BY created_at ASC, id ASC
  LIMIT 1`;

function defaultSigninCodePath(): string {
  return resolve(process.cwd(), SIGNIN_CODE_RELATIVE_PATH);
}

/** The code as typed or pasted, normalized like the setup code: case, spaces and dashes do not matter. */
function canonicalCode(code: string): string {
  return code.replace(/[\s-]/g, "").toUpperCase();
}

/** The one file a code lives in: `<codePath>.<sha256 of the canonical code>`. */
function codeFile(codePath: string, code: string): string {
  return `${codePath}.${createHash("sha256").update(canonicalCode(code), "utf8").digest("hex")}`;
}

/** Removes every issued code except `keep`, and any claim a consume left behind. */
async function removeOtherCodes(codePath: string, keep: string): Promise<void> {
  const prefix = `${basename(codePath)}.`;
  const names = await readdir(dirname(codePath)).catch(() => [] as string[]);
  await Promise.all(
    names
      .filter((name) => name.startsWith(prefix) && name !== basename(keep))
      .map((name) => rm(join(dirname(codePath), name), { force: true })),
  );
}

/** How long an issue may hold the lock before a later `./awesomic open` treats it as abandoned. */
const ISSUE_LOCK_STALE_MS = 30_000;
const ISSUE_LOCK_WAIT_MS = 10_000;
const ISSUE_LOCK_POLL_MS = 25;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Takes the cross-process issue lock (each `./awesomic open` is its own process) and returns its
 * token. The lock appears whole in one step: its content is written to a private temp file and
 * then hard-linked into place, which fails if any lock exists, so a waiter never reads a half-written
 * lock. A lock that vanishes while it is read means "try again", never "stale". Only a lock whose
 * own timestamp is older than `ISSUE_LOCK_STALE_MS` (a crashed run) is taken over: it is moved
 * aside first and its content re-checked, so a fresh lock is never deleted by mistake. The lock's
 * name does not share the codes' prefix, so code cleanup never touches it.
 */
async function acquireIssueLock(lock: string, waitMs: number): Promise<string> {
  const token = crypto.randomUUID();
  const deadline = Date.now() + waitMs;
  for (;;) {
    const temp = `${lock}.${token}.tmp`;
    await writeFile(temp, `${Date.now()} ${token}\n`, { mode: 0o600 });
    try {
      await link(temp, lock);
      return token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      await rm(temp, { force: true });
    }
    const held = await readFile(lock, "utf8").catch(() => null);
    if (held === null) continue; // released between our attempt and this read
    const since = Number(held.split(" ")[0]);
    if (Number.isFinite(since) && since > 0 && Date.now() - since > ISSUE_LOCK_STALE_MS) {
      const aside = `${lock}.${token}.stale`;
      if (
        await rename(lock, aside).then(
          () => true,
          () => false,
        )
      ) {
        // Moved a lock that is not the stale one we read (it was just retaken): put it back.
        if ((await readFile(aside, "utf8").catch(() => "")) !== held) await link(aside, lock).catch(() => undefined);
        await rm(aside, { force: true });
      }
      continue;
    }
    if (Date.now() > deadline) throw new Error("Another `./awesomic open` is still running. Try again in a moment.");
    await sleep(ISSUE_LOCK_POLL_MS);
  }
}

/** Releases the lock only while it is still this issuer's own. */
async function releaseIssueLock(lock: string, token: string): Promise<void> {
  const held = await readFile(lock, "utf8").catch(() => null);
  if (held?.trim().endsWith(token)) await rm(lock, { force: true });
}

/** Writes a fresh code, replacing every earlier one, and returns it. Exactly one code is live after it. */
export async function issueSigninCode(
  input: { codePath?: string; now?: () => number; lockWaitMs?: number } = {},
): Promise<string> {
  const codePath = input.codePath ?? defaultSigninCodePath();
  await mkdir(dirname(codePath), { recursive: true, mode: 0o700 });
  const lock = join(dirname(codePath), `${basename(codePath)}-issue.lock`);
  const token = await acquireIssueLock(lock, input.lockWaitMs ?? ISSUE_LOCK_WAIT_MS);
  try {
    const issuedAt = (input.now ?? Date.now)();
    const code = generateSetupCode();
    const file = codeFile(codePath, code);
    // A new file every time (the name is the code's hash), so the 0600 mode applies on creation.
    await writeFile(file, `${issuedAt}\n`, { mode: 0o600, flag: "wx" });
    await removeOtherCodes(codePath, file);
    return code;
  } finally {
    await releaseIssueLock(lock, token);
  }
}

/**
 * True exactly once for a current, unexpired code. Claiming is one rename of that code's own
 * file, so two requests with the same code cannot both win and a request never claims a different
 * code; a wrong guess finds no file and changes nothing.
 */
export async function consumeSigninCode(
  given: unknown,
  input: { codePath?: string; now?: () => number } = {},
): Promise<boolean> {
  if (typeof given !== "string" || given.length > 64 || canonicalCode(given).length === 0) return false;
  const codePath = input.codePath ?? defaultSigninCodePath();
  const claimed = `${codePath}.used-${crypto.randomUUID()}`;
  try {
    await rename(codeFile(codePath, given), claimed);
  } catch {
    return false; // no such code, or another request consumed it first
  }
  const stored = await readFile(claimed, "utf8").catch(() => "");
  await rm(claimed, { force: true });
  const issuedAt = Number(stored.trim());
  const now = (input.now ?? Date.now)();
  return Number.isFinite(issuedAt) && issuedAt > 0 && now >= issuedAt && now - issuedAt <= SIGNIN_CODE_TTL_MS;
}
