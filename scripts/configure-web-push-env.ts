import { createECDH, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { loadWebPushConfigFromEnv } from "../worker-engine/src/push/web-push-config.ts";

type Environment = "local" | "development";
type Action = "generated" | "preserved" | "rotated";

type Options = {
  environment: Environment;
  envFile: string;
  publicAppUrl: string;
  rotate: boolean;
  backupFile: string | null;
};

type VapidPair = {
  publicKey: string;
  privateKey: string;
};

type FileIdentity = {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
};

export type ConfigureWebPushInput = Options & {
  repoRoot: string;
  cwd: string;
};

export type ConfigureWebPushResult = {
  action: Action;
  environment: Environment;
};

export type ConfigureWebPushCliRuntime = {
  repoRoot: string;
  cwd: string;
  stdout: (message: string) => void;
  stderr: (message: string) => void;
};

const CANONICAL_ENV_FILE = "worker-engine/.env";
const USAGE =
  "usage: bun scripts/configure-web-push-env.ts --environment <local|development> --env-file worker-engine/.env --public-app-url <origin> [--rotate --backup-file <absolute-path-outside-checkout>]";
const MANAGED_KEYS = [
  "PUSH_NOTIFICATIONS_ENABLED",
  "PUBLIC_APP_URL",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "PUSH_MAX_PER_USER_PER_HOUR",
] as const;

class CliUsageError extends Error {}

function usage(message: string): never {
  throw new CliUsageError(message);
}

function canonicalPublicAppUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("PUBLIC_APP_URL must be a valid absolute HTTP(S) origin");
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("PUBLIC_APP_URL must be a valid absolute HTTP(S) origin");
  }
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("PUBLIC_APP_URL must use HTTPS outside loopback");
  }
  return url.origin;
}

function parseArgs(args: readonly string[]): Options {
  let environment: Environment | null = null;
  let envFile: string | null = null;
  let publicAppUrl: string | null = null;
  let backupFile: string | null = null;
  let rotate = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--rotate") {
      if (rotate) usage("--rotate may be supplied only once");
      rotate = true;
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) usage("option value is missing");
    if (arg === "--environment") {
      if (environment) usage("--environment may be supplied only once");
      if (value !== "local" && value !== "development") {
        usage("--environment must be local or development; Production is not supported by this utility");
      }
      environment = value;
    } else if (arg === "--env-file") {
      if (envFile) usage("--env-file may be supplied only once");
      envFile = value;
    } else if (arg === "--public-app-url") {
      if (publicAppUrl) usage("--public-app-url may be supplied only once");
      try {
        publicAppUrl = canonicalPublicAppUrl(value);
      } catch (error) {
        usage(error instanceof Error ? error.message : "PUBLIC_APP_URL is invalid");
      }
    } else if (arg === "--backup-file") {
      if (backupFile) usage("--backup-file may be supplied only once");
      backupFile = value;
    } else {
      usage("unexpected argument");
    }
    index += 1;
  }

  if (!environment) usage("--environment is required");
  if (!envFile) usage("--env-file is required");
  if (!publicAppUrl) usage("--public-app-url is required");
  if (backupFile && !rotate) usage("--backup-file is accepted only with --rotate");
  return { environment, envFile, publicAppUrl, rotate, backupFile };
}

function readEnvValues(contents: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of contents.split("\n")) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator);
    if (!values.has(key)) values.set(key, line.slice(separator + 1));
  }
  return values;
}

function generatePair(): VapidPair {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const generatedPrivateKey = ecdh.getPrivateKey();
  if (generatedPrivateKey.byteLength > 32) throw new Error("generated P-256 private scalar had an unexpected length");
  const privateKey =
    generatedPrivateKey.byteLength === 32
      ? generatedPrivateKey
      : Buffer.concat([Buffer.alloc(32 - generatedPrivateKey.byteLength), generatedPrivateKey]);
  return {
    publicKey: ecdh.getPublicKey(undefined, "uncompressed").toString("base64url"),
    privateKey: privateKey.toString("base64url"),
  };
}

function validatePairAndCap(pair: VapidPair, hourlyCap: string): void {
  loadWebPushConfigFromEnv({
    PUSH_NOTIFICATIONS_ENABLED: "true",
    VAPID_PUBLIC_KEY: pair.publicKey,
    VAPID_PRIVATE_KEY: pair.privateKey,
    PUSH_MAX_PER_USER_PER_HOUR: hourlyCap,
  });
}

function updateEnv(contents: string, pair: VapidPair, publicAppUrl: string, hourlyCap: string): string {
  const replacements = new Map<string, string>([
    ["PUSH_NOTIFICATIONS_ENABLED", "true"],
    ["PUBLIC_APP_URL", publicAppUrl],
    ["VAPID_PUBLIC_KEY", pair.publicKey],
    ["VAPID_PRIVATE_KEY", pair.privateKey],
    ["PUSH_MAX_PER_USER_PER_HOUR", hourlyCap],
  ]);
  const written = new Set<string>();
  const lines: string[] = [];
  for (const line of contents.split("\n")) {
    const separator = line.indexOf("=");
    const key = separator > 0 ? line.slice(0, separator) : "";
    const replacement = replacements.get(key);
    if (replacement === undefined) {
      lines.push(line);
      continue;
    }
    if (!written.has(key)) lines.push(`${key}=${replacement}`);
    written.add(key);
  }
  while (lines.at(-1) === "") lines.pop();
  for (const key of MANAGED_KEYS) {
    if (!written.has(key)) lines.push(`${key}=${replacements.get(key)}`);
  }
  return `${lines.join("\n")}\n`;
}

function identityOf(stat: Awaited<ReturnType<Awaited<ReturnType<typeof open>>["stat"]>>): FileIdentity {
  return {
    dev: BigInt(stat.dev),
    ino: BigInt(stat.ino),
    size: BigInt(stat.size),
    mtimeNs: "mtimeNs" in stat ? BigInt(stat.mtimeNs as bigint) : BigInt(Math.trunc(stat.mtimeMs * 1_000_000)),
  };
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs;
}

async function readBoundEnv(path: string): Promise<{ contents: string; identity: FileIdentity }> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) {
      throw new Error("worker-engine/.env must be one regular, non-hard-linked file");
    }
    return { contents: await handle.readFile("utf8"), identity: identityOf(stat) };
  } finally {
    await handle.close();
  }
}

async function assertBoundTarget(input: ConfigureWebPushInput): Promise<{ repoRoot: string; envPath: string }> {
  const repoRoot = await realpath(input.repoRoot);
  const cwd = await realpath(input.cwd);
  if (cwd !== repoRoot) throw new Error("run the Web Push setup utility from the exact checkout root");
  if (input.envFile !== CANONICAL_ENV_FILE) {
    throw new Error(`--env-file must be the checkout's exact ${CANONICAL_ENV_FILE}`);
  }
  const workerDirectory = join(repoRoot, "worker-engine");
  const workerStat = await lstat(workerDirectory);
  if (
    !workerStat.isDirectory() ||
    workerStat.isSymbolicLink() ||
    (await realpath(workerDirectory)) !== workerDirectory
  ) {
    throw new Error("worker-engine must be the checkout's canonical non-symlink directory");
  }
  const envPath = join(workerDirectory, ".env");
  await readBoundEnv(envPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new Error("worker-engine/.env is missing; run the workspace setup first");
    throw error;
  });
  return { repoRoot, envPath };
}

async function writeBackup(path: string, repoRoot: string, pair: VapidPair): Promise<void> {
  if (!isAbsolute(path)) throw new Error("--backup-file must be an absolute path outside the checkout");
  const resolvedPath = resolve(path);
  const relativeToRepo = relative(repoRoot, resolvedPath);
  if (relativeToRepo === "" || (!relativeToRepo.startsWith("..") && !isAbsolute(relativeToRepo))) {
    throw new Error("--backup-file must be outside the checkout");
  }
  const parent = dirname(resolvedPath);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const canonicalParent = await realpath(parent);
  if (canonicalParent !== parent) throw new Error("--backup-file parent must be a canonical non-symlink directory");
  let created = false;
  try {
    const handle = await open(resolvedPath, "wx", 0o600);
    created = true;
    try {
      await handle.writeFile(`VAPID_PUBLIC_KEY=${pair.publicKey}\nVAPID_PRIVATE_KEY=${pair.privateKey}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (created) await unlink(resolvedPath).catch(() => undefined);
    throw error;
  }
}

async function replaceEnvAtomic(path: string, contents: string, expected: FileIdentity): Promise<void> {
  const temporaryPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
  let published = false;
  try {
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    const current = await readBoundEnv(path);
    if (!sameIdentity(current.identity, expected)) {
      throw new Error("worker-engine/.env changed during setup; refusing to overwrite the concurrent update");
    }
    await rename(temporaryPath, path);
    published = true;
  } finally {
    if (!published) await unlink(temporaryPath).catch(() => undefined);
  }
}

async function withSetupLock<T>(envPath: string, operation: () => Promise<T>): Promise<T> {
  const lockPath = `${envPath}.web-push-setup-lock`;
  try {
    await mkdir(lockPath, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("another Web Push environment setup is already active for this checkout");
    }
    throw error;
  }
  try {
    return await operation();
  } finally {
    await rmdir(lockPath).catch(() => undefined);
  }
}

export async function configureWebPushEnv(input: ConfigureWebPushInput): Promise<ConfigureWebPushResult> {
  if (input.environment !== "local" && input.environment !== "development") {
    throw new Error("environment must be local or development; Production is not supported by this utility");
  }
  if (input.backupFile && !input.rotate) throw new Error("backupFile is accepted only with explicit rotation");
  const requestedOrigin = canonicalPublicAppUrl(input.publicAppUrl);
  const { repoRoot, envPath } = await assertBoundTarget(input);

  return withSetupLock(envPath, async () => {
    const snapshot = await readBoundEnv(envPath);
    const values = readEnvValues(snapshot.contents);
    const existingOrigin = values.get("PUBLIC_APP_URL")?.trim();
    if (existingOrigin) {
      let canonicalExistingOrigin: string;
      try {
        canonicalExistingOrigin = canonicalPublicAppUrl(existingOrigin);
      } catch {
        throw new Error("existing PUBLIC_APP_URL is invalid; refusing to overwrite shared application config");
      }
      if (canonicalExistingOrigin !== requestedOrigin) {
        throw new Error(
          "existing PUBLIC_APP_URL differs from --public-app-url; refusing to overwrite shared application config",
        );
      }
    }
    const existingPublic = values.get("VAPID_PUBLIC_KEY");
    const existingPrivate = values.get("VAPID_PRIVATE_KEY");
    const hasAnyExistingKey = Boolean(existingPublic || existingPrivate);
    const hourlyCap = values.get("PUSH_MAX_PER_USER_PER_HOUR") || "10";
    let pair: VapidPair;
    let action: Action;

    if (input.rotate) {
      if (hasAnyExistingKey && !input.backupFile) {
        throw new Error("--backup-file is required when rotating existing VAPID keys");
      }
      if (hasAnyExistingKey && (!existingPublic || !existingPrivate)) {
        throw new Error("existing VAPID configuration is incomplete; repair it manually without exposing key material");
      }
      if (hasAnyExistingKey && existingPublic && existingPrivate && input.backupFile) {
        const existingPair = { publicKey: existingPublic, privateKey: existingPrivate };
        validatePairAndCap(existingPair, hourlyCap);
        await writeBackup(input.backupFile, repoRoot, existingPair);
      }
      pair = generatePair();
      action = hasAnyExistingKey ? "rotated" : "generated";
    } else if (!existingPublic && !existingPrivate) {
      pair = generatePair();
      action = "generated";
    } else if (!existingPublic || !existingPrivate) {
      throw new Error("existing VAPID configuration is incomplete; use an approved recovery instead of overwriting it");
    } else {
      pair = { publicKey: existingPublic, privateKey: existingPrivate };
      action = "preserved";
    }

    validatePairAndCap(pair, hourlyCap);
    await replaceEnvAtomic(envPath, updateEnv(snapshot.contents, pair, requestedOrigin, hourlyCap), snapshot.identity);
    return { action, environment: input.environment };
  });
}

export async function runConfigureWebPushCli(
  args: readonly string[],
  runtime: ConfigureWebPushCliRuntime,
): Promise<number> {
  try {
    const options = parseArgs(args);
    const result = await configureWebPushEnv({ ...options, repoRoot: runtime.repoRoot, cwd: runtime.cwd });
    runtime.stdout(
      `Web Push enabled for ${result.environment}; VAPID keypair ${result.action}; secrets were not printed. Environment selection is an operator assertion.`,
    );
    return 0;
  } catch (error) {
    runtime.stderr(error instanceof Error ? error.message : "Web Push environment setup failed");
    if (error instanceof CliUsageError) runtime.stderr(USAGE);
    return 2;
  }
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dir, "..");
  const exitCode = await runConfigureWebPushCli(Bun.argv.slice(2), {
    repoRoot,
    cwd: process.cwd(),
    stdout: console.log,
    stderr: console.error,
  });
  process.exit(exitCode);
}
