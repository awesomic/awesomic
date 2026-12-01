export const SANITIZED_TEST_ENVIRONMENT_MARKER = "somic-sanitized-test-v1";
export const SANITIZED_FULL_SUITE_TIMEOUT_MS = 30_000;
export const SYNTHETIC_TEST_DATABASE_URL = "postgresql://worker:worker_dev@127.0.0.1:5436/worker_engine_test";
export const SYNTHETIC_TEST_OPENROUTER_VALUE = "fake";
export const SYNTHETIC_TEST_SOMIC_SECRET_ENC_KEY = "test-somic-key-material-00000000";
export const SYNTHETIC_TEST_REDIS_URL = "redis://127.0.0.1:6383";
export const SANITIZED_TEST_NETWORK_PROFILE =
  '(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:*"))';

const FORBIDDEN_PROVIDER_OR_CLOUD_ENV = [
  "ANTHROPIC_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "CODEX_API_KEY",
  "CLOUDFLARE_API_TOKEN",
  "DIGITALOCEAN_ACCESS_TOKEN",
  "FIGMA_ACCESS_TOKEN",
  "OPENAI_API_KEY",
  "SANDBOX_BASE_SNAPSHOT_ID",
  "SANDBOX_LAST_KNOWN_GOOD_SNAPSHOT_ID",
  "SPACES_KEY",
  "SPACES_SECRET",
  "VERCEL_OIDC_TOKEN",
  "VERCEL_TOKEN",
] as const;

const ALLOWED_CREDENTIAL_SHAPED_ENV = new Set(["OPENROUTER_API_KEY", "SOMIC_SECRET_ENC_KEY"]);
const CREDENTIAL_SHAPED_ENV =
  /(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|PRIVATE[_-]?KEY|ACCESS[_-]?KEY|DSN)$/i;

type TestEnvironment = Record<string, string | undefined>;
type SanitizedHostPaths = {
  executableDirectories?: readonly string[];
  home?: string;
  playwrightBrowsersPath?: string;
  tmpdir?: string;
};

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

function assertLoopbackUrl(input: string | URL | Request): URL {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`Sanitized worker tests refused external network access to ${url.hostname}`);
  }
  return url;
}

export function createSanitizedFetch(delegate: typeof globalThis.fetch): typeof globalThis.fetch {
  const guarded = (async (input: string | URL | Request, init?: RequestInit) => {
    assertLoopbackUrl(input);
    return delegate(input, init);
  }) as typeof globalThis.fetch;
  guarded.preconnect = (input) => {
    assertLoopbackUrl(input);
    delegate.preconnect?.(input);
  };
  return guarded;
}

export function sanitizedTestTimeoutArgs(testPaths: readonly string[]): string[] {
  return testPaths.length === 0 ? [`--timeout=${SANITIZED_FULL_SUITE_TIMEOUT_MS}`] : [];
}

export function sanitizedTestCommand(
  testArgs: readonly string[],
  platform = process.platform,
  sandboxExecutable = Bun.which("sandbox-exec"),
): string[] {
  if (platform !== "darwin") {
    throw new Error(
      `Sanitized worker tests require an OS network-confinement implementation; ${platform} is not supported yet`,
    );
  }
  if (!sandboxExecutable) {
    throw new Error("Sanitized worker tests require sandbox-exec for loopback-only network confinement");
  }
  return [sandboxExecutable, "-p", SANITIZED_TEST_NETWORK_PROFILE, process.execPath, ...testArgs];
}

export function createSanitizedTestEnvironment(hostPaths: SanitizedHostPaths = {}): Record<string, string> {
  const executableDirectories = [...new Set(hostPaths.executableDirectories ?? [])];
  return {
    BCRYPT_COST_TEST_OVERRIDE: "4",
    DATABASE_URL: SYNTHETIC_TEST_DATABASE_URL,
    HOME: hostPaths.home ?? "/tmp/somic-sanitized-test-home",
    OPENROUTER_API_KEY: SYNTHETIC_TEST_OPENROUTER_VALUE,
    PATH: [...executableDirectories, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    ...(hostPaths.playwrightBrowsersPath ? { PLAYWRIGHT_BROWSERS_PATH: hostPaths.playwrightBrowsersPath } : {}),
    PORT: "3003",
    REDIS_URL: SYNTHETIC_TEST_REDIS_URL,
    RENDERER_SETTLE_MS: "10",
    SKIP_EMAIL_VERIFICATION: "false",
    SOMIC_SECRET_ENC_KEY: SYNTHETIC_TEST_SOMIC_SECRET_ENC_KEY,
    SOMIC_TEST_ENVIRONMENT: SANITIZED_TEST_ENVIRONMENT_MARKER,
    TMPDIR: hostPaths.tmpdir ?? "/tmp",
  };
}

export function assertSanitizedTestEnvironment(env: TestEnvironment): void {
  if (env.SOMIC_TEST_ENVIRONMENT !== SANITIZED_TEST_ENVIRONMENT_MARKER) {
    throw new Error("Sanitized worker test environment marker is missing");
  }
  if (env.SOMIC_SECRET_ENC_KEY !== SYNTHETIC_TEST_SOMIC_SECRET_ENC_KEY) {
    throw new Error("Sanitized worker test environment refused a non-synthetic SOMIC_SECRET_ENC_KEY");
  }
  if (env.OPENROUTER_API_KEY !== SYNTHETIC_TEST_OPENROUTER_VALUE) {
    throw new Error("Sanitized worker test environment refused a non-synthetic OPENROUTER_API_KEY");
  }
  if (env.DATABASE_URL !== SYNTHETIC_TEST_DATABASE_URL) {
    throw new Error("Sanitized worker test environment refused a non-synthetic DATABASE_URL");
  }
  if (env.REDIS_URL !== SYNTHETIC_TEST_REDIS_URL) {
    throw new Error("Sanitized worker test environment refused a non-synthetic REDIS_URL");
  }
  for (const name of FORBIDDEN_PROVIDER_OR_CLOUD_ENV) {
    if (env[name]) throw new Error(`Sanitized worker test environment refused ${name}`);
  }
  for (const [name, value] of Object.entries(env)) {
    if (value && CREDENTIAL_SHAPED_ENV.test(name) && !ALLOWED_CREDENTIAL_SHAPED_ENV.has(name)) {
      throw new Error(`Sanitized worker test environment refused credential-shaped ${name}`);
    }
  }
}

export async function assertRequiredTestDatabase(
  databaseUrl: string | undefined,
  hasPgvector: (databaseUrl: string) => Promise<boolean>,
): Promise<void> {
  if (!databaseUrl) throw new Error("Required worker test database is missing DATABASE_URL");
  let pgvectorInstalled: boolean;
  try {
    pgvectorInstalled = await hasPgvector(databaseUrl);
  } catch {
    throw new Error("Required worker test database pgvector check failed");
  }
  if (!pgvectorInstalled) {
    throw new Error("Required worker test database must provide pgvector (pgvector/pgvector:pg16)");
  }
}
