import { type InternalAdmissionMode, parseInternalAdmissionMode } from "@/auth/internal-admission.ts";
import { resolveAwesomicUrl } from "@/awesomic-cloud/awesomic-url.ts";
import {
  PROVIDER_SUBSCRIPTION_HOST_SINGLE_WORKER_ATTESTED_ENV,
  providerSubscriptionHostSingleWorkerAttested,
} from "@/integrations/provider-subscription-contract.ts";
import { loadOneSignalConfigFromEnv, type OneSignalConfig } from "@/push/onesignal-sender.ts";
import { loadWebPushConfigFromEnv, type WebPushConfig } from "@/push/web-push-config.ts";
import { assertLocalSandboxWorkspaceNamespace } from "@/sandbox/chat-sandbox-name.ts";
import { CLOUD_RUNNER_API_KEY_ENV, CLOUD_RUNNER_TEMPLATE_ENV } from "@/sandbox/cloud-runner/cloud-runner-identity.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";
import { serverProviderKey } from "@/shared/server-provider-keys.ts";

/** The cloud runner's provisioning env keys (Awesomic Cloud's names; neutral in the open-source edition). */
export { CLOUD_RUNNER_API_KEY_ENV, CLOUD_RUNNER_TEMPLATE_ENV };

/**
 * Environment configuration parsing and validation.
 * Reads from process.env, validates required vars, returns typed config.
 */

export interface WorkerConfig {
  /** Deployment-owned account creation policy exposed to auth routes and the login UI. */
  internalAdmissionMode: InternalAdmissionMode;
  webPush: WebPushConfig;
  oneSignal: OneSignalConfig;
  /** Canonical browser origin used for server-built Web Push navigation. */
  publicAppUrl: string;
  trialPublicAppUrl?: string | null;
  /**
   * Optional: a Studio boots with no provider key; a keyless turn is refused before any provider.
   * The three provider keys are live getters over `serverProviderKey` (env first, then the key an
   * admin saved in Settings), so a key saved after boot is seen without a restart. Read them at use
   * time; a copy taken at boot goes stale.
   */
  anthropicApiKey: string | undefined;
  openrouterApiKey: string | undefined;
  openAiApiKey: string | null;
  /** Dream safety screen model (SAFETY_SCREEN_MODEL); null uses the code default. */
  safetyScreenModel: string | null;
  /** Dream safety investigator model (SAFETY_INVESTIGATOR_MODEL); null uses the code default. */
  safetyInvestigatorModel: string | null;
  imageGenModel: string;
  videoGenModel: string;
  redisUrl: string;
  databaseUrl: string;
  workerConcurrency: number;
  /** Identical worker processes sharing this Redis queue (WORKER_REPLICAS, default 1). */
  workerReplicas: number;
  /** Shared queue cap across every worker: workerConcurrency × workerReplicas. */
  queueGlobalMaxActive: number;
  /** Retry cap: after this many consecutive failed turns, the worker stops
   *  re-running a session (archives it) instead of looping on a persistent
   *  failure. Guards against runaway cost (prod 2026-05-27). */
  maxConsecutiveTurnFailures: number;
  /** Absolute per-session turn ceiling. Off by default (0): a session runs as
   *  many turns as the work needs. `maxConsecutiveTurnFailures` stops a failing
   *  session and the durable session budget stops an expensive one; counting
   *  healthy turns adds nothing either of them does not already cover. */
  maxSessionTurns: number;
  /** Max no-progress interval inside one v2 agent turn before aborting, when no
   *  tool is in flight (a silent provider = a hang). */
  agentTurnIdleTimeoutMs: number;
  /** Retired absolute auto-compaction cap. The value is ignored — thresholds
   *  derive from the model context window — and is parsed only so the boot
   *  warning can tell operators to delete a still-set env var. */
  agentAutoCompactTokens: number;
  /** Fraction of the active model's context window where automatic
   *  compaction fires. 0 disables automatic compaction. */
  agentAutoCompactWindowFraction: number;
  /** True when AGENT_AUTO_COMPACT_WINDOW_FRACTION was present but invalid and
   *  the default fraction was used. Consumed by the once-per-boot warning. */
  agentAutoCompactWindowFractionInvalid: boolean;
  /** Shared cheap model for low-latency worker-side calls. */
  fastModel: string;
  /** Cheap model used to summarize a transcript during compaction. */
  compactSummaryModel: string;
  /** Legacy internal admin-alert thresholds. Durable user stops use the session budget below. */
  sessionCostWarnUsd: number;
  sessionCostHardUsd: number;
  /** Durable per-session ceiling; null (the default) means the user's balance is
   *  the only limit. `sessionBudgetStepUsd` is the increment a Continue answer
   *  grants, and is only reachable when a ceiling is configured. */
  sessionBudgetDefaultUsd: number | null;
  sessionBudgetStepUsd: number;
  stepTimeoutMs: number;
  heartbeatIntervalMs: number;
  port: number;
  autoMigrate: boolean;
  staleCheckIntervalMs: number;
  webhookUrl: string | null;
  requireAuth: boolean;
  corsOrigins: string[];
  /** Automated artifact disk-hygiene daemon (orphan-dir reaper + age-based
   *  checkpoint GC). Default ON — it is the backstop that keeps the artifacts
   *  volume from filling; set ARTIFACT_GC_ENABLED=false to disable. */
  artifactGcEnabled: boolean;
  /** How often the artifact GC daemon runs a sweep. Default 1h. */
  artifactGcIntervalMs: number;
  /** Tasks with no update for longer than this get their non-user checkpoints
   *  pruned to `checkpointIdleKeep`. Default 30 days. */
  checkpointIdleDays: number;
  /** Non-user checkpoints retained per idle task. Default 1. */
  checkpointIdleKeep: number;
  /** Runs the scheduled-runs cron daemon. Default OFF because it can spend
   *  tokens autonomously; set SCHEDULER_ENABLED=true per deployment. */
  schedulerEnabled: boolean;
  /** Runs the storage cleanup daemon. Default OFF; set STORAGE_SWEEP_ENABLED=true per deployment. */
  storageSweepEnabled: boolean;
  /** Cadence for the storage cleanup daemon. */
  storageSweepIntervalMs: number;
  /** Optional age cap for user checkpoints. Null means user checkpoints are untouched. */
  checkpointMaxAgeDays: number | null;
  billingEnabled: boolean;
  stripeSecretKey: string | null;
  billingSlackTimeoutMs: number;
  billingMarginPercent: number;
  /** DigitalOcean runtime server add-on (RFC). All default OFF/empty. */
  runtimeServersEnabled: boolean;
  /** Per-RPC budget for project server app status checks. */
  runtimeAppStatusTimeoutMs: number;
  /** Separate Stripe webhook secret for the runtime subscription endpoint. */
  stripeRuntimeWebhookSecret: string | null;
  /** DO Personal Access Token — provider control plane. Never logged. */
  digitaloceanApiToken: string | null;
  /** Cloud runner account key. It remains worker-only and is redacted by config serialization. */
  cloudRunnerApiKey: string | null;
  /** Immutable cloud runner template reference. */
  cloudRunnerTemplate: CloudRunnerTemplate | null;
  /** Every Studio-created instance carries this exact metadata key/value. */
  cloudRunnerControlPlaneTag: Readonly<{ name: typeof CLOUD_RUNNER_CONTROL_PLANE_TAG_NAME; value: string }>;
  /** Public worker/control-plane URL the Droplet runner calls for heartbeat/token verification. */
  runtimeControlPlaneUrl: string | null;
  /** Awesomic gateway/proxy IPs allowed inbound to runtime Droplets (firewall). */
  runtimeGatewayIps: string[];
  runtimeVpcUuid: string | null;
  runtimeImageSlug: string;
  runtimeRunnerNetworkMode: "tunnel" | "private_vpc";
  /** Replica role: tunnel RPCs and previews are forwarded to this internal hub origin. */
  runnerHubUrl: string | null;
  /** Hub role: listen for replica RPC/preview hops on this internal-only port. */
  runnerHubInternalPort: number | null;
  // RAG / templates (Feature 16). All have safe defaults — required only
  // when ingest jobs run or template_match phase is enabled.
  embedModel: string;
  embedDim: number;
  ragMinSimilarity: number;
  ragEmbedTimeoutMs: number;
  // PR-C — confidence-band thresholds (Req 2.3). Defaults match the
  // template_match step's hardcoded constants until v1 ships, then this
  // config takes precedence so eval-driven calibration doesn't require a
  // code release. T_HIGH > T_MID is enforced at load time.
  ragTHigh: number;
  ragTMid: number;
  // PR-C feature gate (Req 2.3 / §3.5). When false, band=high is treated
  // as band=mid (long pipeline + injection) — the same fence-post PR-B
  // ships with. Flip to true only after PR-B has soaked ≥ 2 weeks AND
  // eval data shows T_HIGH clearing on real briefs (not just seed corpus).
  ragShortPathEnabled: boolean;
  // Cursor agent provider (cursor-agent CLI). Default OFF: even when the code
  // ships, a task/schedule can only SELECT the cursor provider when this flag is
  // true, so it stays dark in prod until allowance controls + Admin-API cost
  // reconciliation are verified with a real Cursor Team key. Flip via
  // CURSOR_PROVIDER_ENABLED=true.
  cursorProviderEnabled: boolean;
  // Cursor Admin API (host-side allowance/charge reconciliation + the monthly cap). Null
  // when unset — the cursor usage reconciler no-ops without the admin key.
  cursorAdminApiKey: string | null;
  // The Cursor Team member email that Studio's service CURSOR_API_KEY belongs to
  // — the target for set_spend_limit and the member whose spend we reconcile.
  cursorServiceEmail: string | null;
  // Hard monthly Cursor metered-allowance ceiling in USD (default $5,000). Enforced two ways:
  // Cursor's native set_spend_limit (hard) + our best-effort ledger guard.
  cursorMonthlyCapUsd: number;
  // Cursor-first routing: spend the Cursor budget on Claude/GPT model work before
  // falling back to the native provider's own key. Default OFF; independent of
  // cursorProviderEnabled (but a no-op unless it is also on).
  cursorRoutingEnabled: boolean;
  // Allow Cursor-first routing to fire for turns that execute in an isolated
  // runtime (Vercel microVM / DO droplet). Both now bake in cursor-agent (the
  // Vercel base snapshot + runner-bootstrap v12) and reach the host key via the
  // /proxy/cursor broker, so the old "fails closed in-sandbox" block is lifted
  // per-env once that path is verified live. Default OFF: keeps the reviewed
  // host-only routing until an operator opts a runtime in (CURSOR_ROUTE_IN_ISOLATED).
  cursorRouteInIsolatedRuntimes: boolean;
  // Vercel Sandbox isolated runtime (Phase 1+). All fields null when
  // USE_VERCEL_SANDBOX=false so existing boot path is unaffected.
  useVercelSandbox: boolean;
  vercelToken: string | null;
  vercelTeamId: string | null;
  vercelProjectId: string | null;
  vercelOidcToken: string | null;
  sandboxBaseSnapshotId: string | null;
  /** Public hostname of worker process, e.g. https://worker.example.com — used by in-sandbox codex to reach host proxy. */
  sandboxProxyPublicBaseUrl: string | null;
  /** Public disposable app gateway emission kill-switch, parsed once at config boundary. */
  vercelPublicAppGatewayEnabled: boolean;
  /**
   * Cloudflare for SaaS on the zone that fronts this Studio's app host: client custom
   * domains are registered there as custom hostnames. Both null → custom domains
   * cannot be connected on this server (the Domains routes say so).
   */
  cloudflareSaasApiToken: string | null;
  cloudflareSaasZoneId: string | null;
  /** Awesomic for Connect, content and the gateway (`AWESOMIC_URL`); `null` = this is Awesomic, no Connect. */
  awesomicUrl: string | null;
  /**
   * Personal apps through Composio. Absent key = the Apps connections feature is
   * hidden (catalog says `enabled: false`, every other /apps route is 404). The
   * key and webhook secret stay in the worker: never in any agent env allowlist.
   */
  composioApiKey: string | null;
  composioWebhookSecret: string | null;
  /** Composio REST origin; local QA points it at the fake (`apps/testing/fake-composio.ts`). */
  composioBaseUrl: string;
  /** Origin the connect chain runs on when it differs from the app's (system-browser hop). */
  appsConnectOrigin: string | null;
  /**
   * Extra raw USD Composio adds to every app action in this environment, on top
   * of the list price (`apps/app-pricing.ts`): Production's IP allowlist adds
   * 0.0001. `COMPOSIO_CALL_SURCHARGE_USD`, default 0.
   */
  composioCallSurchargeUsd: number;
}
/**
 * No per-chat ceiling by default. What a user may spend is their balance, and
 * `checkQuota` already enforces it where the money is actually decided: every
 * turn admission (402 BILLING_QUOTA_EXCEEDED) and again before a sandbox is
 * provisioned, against the team budget, the per-user monthly cap, and credits.
 * A second ceiling on top of that only interrupted people to approve their own
 * paid work. Set SESSION_BUDGET_DEFAULT_USD to re-arm one.
 */
export const DEFAULT_SESSION_BUDGET_USD: number | null = null;
/** Granted by a Continue answer, and only reachable when a ceiling is set. */
export const DEFAULT_SESSION_BUDGET_STEP_USD = 25;
/** `BILLING_MARGIN_PERCENT` when unset: 100 is cost × 2. */
export const DEFAULT_BILLING_MARGIN_PERCENT = 100;
export const SESSION_BUDGET_DEFAULT_USD_ENV = "SESSION_BUDGET_DEFAULT_USD";
export const SESSION_BUDGET_STEP_USD_ENV = "SESSION_BUDGET_STEP_USD";
/**
 * Compiled-in default for IMAGE_GEN_MODEL. The `-preview` alias this replaced
 * is past Google's 2026-06-25 shutdown date and now survives on a single AI
 * Studio route with both Vertex endpoints down.
 */
export const DEFAULT_IMAGE_GEN_MODEL = "google/gemini-3.1-flash-image";

/** Compiled-in default for VIDEO_GEN_MODEL. */
export const DEFAULT_VIDEO_GEN_MODEL = "google/veo-3.1-lite";

export const PROJECTS_STORAGE_DRIVER_ENV = "PROJECTS_STORAGE_DRIVER";
export const SPACES_ENDPOINT = "SPACES_ENDPOINT";
export const SPACES_BUCKET = "SPACES_BUCKET";
export const SPACES_REGION = "SPACES_REGION";
export const SPACES_KEY = "SPACES_KEY";
export const SPACES_SECRET = "SPACES_SECRET";

const SPACES_STORAGE_ENV_KEYS = [SPACES_ENDPOINT, SPACES_BUCKET, SPACES_REGION, SPACES_KEY, SPACES_SECRET] as const;

export interface SpacesStorageConfig {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  toJSON(): {
    endpoint: string;
    bucket: string;
    region: string;
    accessKeyId: "[redacted]";
    secretAccessKey: "[redacted]";
  };
}

class ConfigError extends Error {
  constructor(public readonly missing: string[]) {
    super(`Missing required environment variables: ${missing.join(", ")}`);
    this.name = "ConfigError";
  }
}

function requireEnv(name: string, errors: string[]): string {
  const value = process.env[name];
  if (!value) {
    errors.push(name);
    return "";
  }
  return value;
}

function parseIntEnv(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) return fallback;
  const parsed = parseInt(value, 10);
  if (Number.isNaN(parsed)) return fallback;
  return parsed;
}

function parsePositiveIntLiteral(value: string): number | null {
  const normalized = value.trim();
  if (!/^[1-9]\d*$/.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function parseBoundedPositiveInt(value: string | undefined, fallback: number, maximum: number): number {
  if (!value) return fallback;
  const parsed = parsePositiveIntLiteral(value);
  return parsed === null ? fallback : Math.min(parsed, maximum);
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) return fallback;
  return parsePositiveIntLiteral(value) ?? fallback;
}

function parseNonNegativeIntEnv(name: string, fallback: number): number {
  const value = process.env[name]?.trim();
  if (!value || !/^(0|[1-9]\d*)$/.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

function parseOptionalPositiveIntEnv(name: string): number | null {
  const value = process.env[name];
  if (!value) return null;
  return parsePositiveIntLiteral(value);
}

/** A non-negative USD amount; unset, malformed or negative reads as 0. */
function parseNonNegativeUsdEnv(name: string): number {
  const value = process.env[name]?.trim();
  if (!value || !/^\d+(\.\d+)?$/.test(value)) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseFloatEnv(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) return fallback;
  const parsed = parseFloat(value);
  if (Number.isNaN(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export const AGENT_AUTO_COMPACT_WINDOW_FRACTION_ENV = "AGENT_AUTO_COMPACT_WINDOW_FRACTION";
export const DEFAULT_AGENT_AUTO_COMPACT_WINDOW_FRACTION = 0.9;

interface AutoCompactWindowFractionConfig {
  value: number;
  invalid: boolean;
}

/** Strictly parse the complete decimal literal. 0 deliberately disables. */
export function parseAgentAutoCompactWindowFraction(value: string | undefined): AutoCompactWindowFractionConfig {
  if (value === undefined) {
    return { value: DEFAULT_AGENT_AUTO_COMPACT_WINDOW_FRACTION, invalid: false };
  }

  const normalized = value.trim();
  if (!/^[+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(normalized)) {
    return { value: DEFAULT_AGENT_AUTO_COMPACT_WINDOW_FRACTION, invalid: true };
  }

  const parsed = Number(normalized);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    return { value: DEFAULT_AGENT_AUTO_COMPACT_WINDOW_FRACTION, invalid: true };
  }
  return { value: parsed, invalid: false };
}

function parsePositiveFloatEnv(name: string, fallback: number): number {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Same parse, but the fallback may be `null` — an absent limit, not a zero one. */
function parseOptionalPositiveFloatEnv(name: string, fallback: number | null): number | null {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function readNonEmptyEnv(env: NodeJS.ProcessEnv | Record<string, string | undefined>, name: string): string | null {
  const value = env[name]?.trim();
  return value ? value : null;
}

export const DEFAULT_COMPOSIO_BASE_URL = "https://backend.composio.dev";

/** An absolute http(s) origin (no path, query or credentials); `fallback` when unset. */
function parseHttpOrigin(value: string | undefined, fallback: string, name: string): string {
  const raw = value?.trim() || fallback;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} must be an absolute HTTP(S) origin`);
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(`${name} must be an absolute HTTP(S) origin`);
  }
  return url.origin;
}

/**
 * Registrable domain for published sites (`<slug>.<domain>`): `SITES_BASE_DOMAIN`, else this
 * instance's default. Use a different registrable domain from the app host, so a site's scripts
 * can never set cookies the app reads.
 */
export function sitesBaseDomain(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string {
  return (
    readNonEmptyEnv(env, "SITES_BASE_DOMAIN")?.toLowerCase().replace(/\.$/, "") ?? instanceDefaults.sitesBaseDomain
  );
}

export function parsePublicAppUrl(value: string | undefined, requireExplicit = false): string {
  const trimmed = value?.trim();
  if (!trimmed && requireExplicit) {
    throw new Error("PUBLIC_APP_URL is required when push is enabled");
  }
  const raw = trimmed || "http://localhost:5173";
  let url: URL;
  try {
    url = new URL(raw);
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
  const devOnlyHosts = [
    "localhost",
    "127.0.0.1",
    "[::1]",
  ];
  if (requireExplicit && devOnlyHosts.includes(url.hostname)) {
    throw new Error("PUBLIC_APP_URL must be a public HTTPS origin when push is enabled");
  }
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("PUBLIC_APP_URL must use HTTPS outside loopback");
  }
  return url.origin;
}

export function getRequiredSpacesStorageConfigFromEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  context = `${PROJECTS_STORAGE_DRIVER_ENV}=spaces`,
): SpacesStorageConfig {
  const values = Object.fromEntries(SPACES_STORAGE_ENV_KEYS.map((key) => [key, readNonEmptyEnv(env, key)])) as Record<
    (typeof SPACES_STORAGE_ENV_KEYS)[number],
    string | null
  >;
  const missing = SPACES_STORAGE_ENV_KEYS.filter((key) => !values[key]);
  if (missing.length > 0) {
    throw new Error(`${context} requires ${missing.join(", ")}`);
  }

  try {
    new URL(values.SPACES_ENDPOINT!);
  } catch {
    throw new Error(`${SPACES_ENDPOINT} must be a valid absolute URL`);
  }

  return {
    endpoint: values.SPACES_ENDPOINT!,
    bucket: values.SPACES_BUCKET!,
    region: values.SPACES_REGION!,
    accessKeyId: values.SPACES_KEY!,
    secretAccessKey: values.SPACES_SECRET!,
    toJSON() {
      return {
        endpoint: this.endpoint,
        bucket: this.bucket,
        region: this.region,
        accessKeyId: "[redacted]",
        secretAccessKey: "[redacted]",
      };
    },
  };
}

/** Loopback dev origins plus this instance's extra origins (`instance-defaults.ts`). */
export const DEFAULT_CORS_ORIGINS: readonly string[] = [
  "http://localhost:5173",
  "http://localhost:5174",
  "http://127.0.0.1:5173",
  "http://127.0.0.1:5174",
  ...instanceDefaults.extraCorsOrigins,
];

const STUDIO_APP_ORIGIN_HOSTS: ReadonlySet<string> = new Set(instanceDefaults.appOriginHosts);
export const DEFAULT_STORAGE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
// The default keeps the combined primary and dedicated PostgreSQL pools below
// the conservative 80-connection budget for a default PostgreSQL instance.
export const DEFAULT_WORKER_CONCURRENCY = 20;
export const WORKER_REPLICAS_ENV = "WORKER_REPLICAS";
export const DEFAULT_WORKER_REPLICAS = 1;

/**
 * WORKER_REPLICAS: how many identical worker processes run against one Redis
 * queue. Compose starts that many and passes the same value to each process.
 * Unset means one worker. Anything else that is not a positive integer is
 * invalid (null), and loadConfig refuses to boot rather than silently run
 * the whole deployment at one worker's queue cap.
 */
export function parseWorkerReplicas(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return DEFAULT_WORKER_REPLICAS;
  return parsePositiveIntLiteral(value);
}

/**
 * The queue's active-turn cap is shared by every worker (one Redis active set),
 * while each process runs its own `workerConcurrency` consumer loops. The cap
 * is therefore the sum of every worker's slots.
 */
export function deriveQueueGlobalMaxActive(workerConcurrency: number, workerReplicas: number): number {
  return workerConcurrency * workerReplicas;
}

function parseCorsOrigins(envValue: string | undefined): string[] {
  if (!envValue) return [...DEFAULT_CORS_ORIGINS];
  return envValue
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Historical name retained; this is the mandatory Studio control-plane metadata key. */
export const CLOUD_RUNNER_CONTROL_PLANE_TAG_NAME = "studio_control_plane";
/** Reserved for the worker account key; user keychains must never use this name. */
export const CLOUD_RUNNER_RESERVED_KEYCHAIN_NAME = CLOUD_RUNNER_API_KEY_ENV;

export interface CloudRunnerTemplate {
  name: string;
  revision: number;
  ref: string;
}

/** New projects use the cloud runner only when every production provisioning input is present. */
export function provisionsCloudRunnerProjectRunners(
  config: Partial<Pick<WorkerConfig, "cloudRunnerApiKey" | "cloudRunnerTemplate" | "runtimeControlPlaneUrl">>,
): boolean {
  return Boolean(config.cloudRunnerApiKey && config.cloudRunnerTemplate && config.runtimeControlPlaneUrl?.trim());
}

export function parseCloudRunnerTemplate(value: string | undefined): CloudRunnerTemplate | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const match = /^([a-z0-9][a-z0-9-]{1,62})@([1-9][0-9]*)$/.exec(trimmed);
  if (!match) {
    throw new Error(`${CLOUD_RUNNER_TEMPLATE_ENV} must pin a template revision as <name>@<revision>`);
  }
  const revision = Number(match[2]);
  if (!Number.isSafeInteger(revision)) {
    throw new Error(`${CLOUD_RUNNER_TEMPLATE_ENV} revision must be a safe positive integer`);
  }
  return { name: match[1] as string, revision, ref: trimmed };
}

type ServerProviderKeyFields = Pick<WorkerConfig, "anthropicApiKey" | "openrouterApiKey" | "openAiApiKey">;

function withConfigRedaction<T extends Record<string, unknown>>(config: T): T & ServerProviderKeyFields {
  const live = Object.defineProperties(config, {
    anthropicApiKey: { enumerable: true, configurable: true, get: () => serverProviderKey("anthropic") },
    openrouterApiKey: { enumerable: true, configurable: true, get: () => serverProviderKey("openrouter") },
    openAiApiKey: { enumerable: true, configurable: true, get: () => serverProviderKey("openai") ?? null },
  }) as T & ServerProviderKeyFields;
  return Object.assign(live, {
    toJSON() {
      return {
        ...live,
        cloudRunnerApiKey: live.cloudRunnerApiKey ? "[redacted]" : null,
        anthropicApiKey: live.anthropicApiKey ? "[redacted]" : undefined,
        openrouterApiKey: live.openrouterApiKey ? "[redacted]" : undefined,
        openAiApiKey: live.openAiApiKey ? "[redacted]" : null,
        toJSON: undefined,
      };
    },
  });
}

/**
 * Fields derived purely from env defaults — no required/strict-mode dichotomy.
 * Shared between loadConfig (strict) and loadConfigSafe (permissive).
 */
function buildCommonFields(): Omit<
  WorkerConfig,
  "anthropicApiKey" | "openrouterApiKey" | "openAiApiKey" | "redisUrl" | "databaseUrl"
> {
  const fastModel = process.env.FAST_MODEL ?? "claude-haiku-4-5-20251001";
  const autoCompactWindowFraction = parseAgentAutoCompactWindowFraction(
    process.env[AGENT_AUTO_COMPACT_WINDOW_FRACTION_ENV],
  );
  const webPush = loadWebPushConfigFromEnv(process.env);
  const oneSignal = loadOneSignalConfigFromEnv(process.env);
  const publicAppUrl = parsePublicAppUrl(process.env.PUBLIC_APP_URL, webPush.enabled || oneSignal.enabled);
  const trialHostname = new URL(publicAppUrl).hostname;
  const trialLocalOrigin =
    trialHostname === "localhost" ||
    trialHostname.endsWith(".localhost") ||
    trialHostname.startsWith("127.") ||
    trialHostname.startsWith("[::ffff:") ||
    ["[::1]", "[::]", "0.0.0.0"].includes(trialHostname);
  const workerConcurrency = parseIntEnv("WORKER_CONCURRENCY", DEFAULT_WORKER_CONCURRENCY);
  const workerReplicas = parseWorkerReplicas(process.env[WORKER_REPLICAS_ENV]) ?? DEFAULT_WORKER_REPLICAS;
  return {
    internalAdmissionMode: parseInternalAdmissionMode(process.env.INTERNAL_ADMISSION_MODE, publicAppUrl),
    webPush,
    oneSignal,
    publicAppUrl,
    trialPublicAppUrl:
      process.env.PUBLIC_APP_URL?.trim() &&
      (!trialLocalOrigin || process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test")
        ? publicAppUrl
        : null,
    imageGenModel: process.env.IMAGE_GEN_MODEL ?? DEFAULT_IMAGE_GEN_MODEL,
    videoGenModel: process.env.VIDEO_GEN_MODEL ?? DEFAULT_VIDEO_GEN_MODEL,
    workerConcurrency,
    workerReplicas,
    queueGlobalMaxActive: deriveQueueGlobalMaxActive(workerConcurrency, workerReplicas),
    maxConsecutiveTurnFailures: parseIntEnv("MAX_CONSECUTIVE_TURN_FAILURES", 3),
    maxSessionTurns: parseIntEnv("MAX_SESSION_TURNS", 0),
    agentTurnIdleTimeoutMs: parseIntEnv("AGENT_TURN_IDLE_TIMEOUT_MS", 0),
    agentAutoCompactTokens: parseNonNegativeIntEnv("AGENT_AUTO_COMPACT_TOKENS", 0),
    agentAutoCompactWindowFraction: autoCompactWindowFraction.value,
    agentAutoCompactWindowFractionInvalid: autoCompactWindowFraction.invalid,
    fastModel,
    compactSummaryModel: process.env.COMPACT_SUMMARY_MODEL ?? fastModel,
    sessionCostWarnUsd: parseFloatEnv("SESSION_COST_WARN_USD", 0),
    sessionCostHardUsd: parseFloatEnv("SESSION_COST_HARD_USD", 0),
    sessionBudgetDefaultUsd: parseOptionalPositiveFloatEnv(SESSION_BUDGET_DEFAULT_USD_ENV, DEFAULT_SESSION_BUDGET_USD),
    sessionBudgetStepUsd: parsePositiveFloatEnv(SESSION_BUDGET_STEP_USD_ENV, DEFAULT_SESSION_BUDGET_STEP_USD),
    stepTimeoutMs: parseIntEnv("STEP_TIMEOUT_MS", 1_800_000),
    heartbeatIntervalMs: parseIntEnv("HEARTBEAT_INTERVAL_MS", 30_000),
    port: parseIntEnv("PORT", 3000),
    autoMigrate: process.env.AUTO_MIGRATE !== "false",
    staleCheckIntervalMs: parseIntEnv("STALE_CHECK_INTERVAL_MS", 300_000),
    webhookUrl: process.env.WEBHOOK_URL || null,
    requireAuth: process.env.REQUIRE_AUTH !== "false",
    corsOrigins: parseCorsOrigins(process.env.CORS_ORIGINS),
    artifactGcEnabled: process.env.ARTIFACT_GC_ENABLED !== "false",
    artifactGcIntervalMs: parseIntEnv("ARTIFACT_GC_INTERVAL_MS", 3_600_000),
    checkpointIdleDays: parseIntEnv("CHECKPOINT_IDLE_DAYS", 30),
    checkpointIdleKeep: parseIntEnv("CHECKPOINT_IDLE_KEEP", 1),
    billingEnabled: process.env.BILLING_ENABLED === "true",
    schedulerEnabled: process.env.SCHEDULER_ENABLED === "true",
    storageSweepEnabled: process.env.STORAGE_SWEEP_ENABLED === "true",
    storageSweepIntervalMs: parsePositiveIntEnv("STORAGE_SWEEP_INTERVAL_MS", DEFAULT_STORAGE_SWEEP_INTERVAL_MS),
    checkpointMaxAgeDays: parseOptionalPositiveIntEnv("CHECKPOINT_MAX_AGE_DAYS"),
    stripeSecretKey: process.env.STRIPE_SECRET_KEY || null,
    safetyScreenModel: readNonEmptyEnv(process.env, "SAFETY_SCREEN_MODEL"),
    safetyInvestigatorModel: readNonEmptyEnv(process.env, "SAFETY_INVESTIGATOR_MODEL"),
    billingSlackTimeoutMs: parsePositiveIntEnv("BILLING_SLACK_TIMEOUT_MS", 5_000),
    billingMarginPercent: parseFloatEnv("BILLING_MARGIN_PERCENT", DEFAULT_BILLING_MARGIN_PERCENT),
    runtimeServersEnabled: process.env.RUNTIME_SERVERS_ENABLED === "true",
    runtimeAppStatusTimeoutMs: parseIntEnv("RUNTIME_APP_STATUS_TIMEOUT_MS", 2_500),
    stripeRuntimeWebhookSecret: process.env.STRIPE_RUNTIME_WEBHOOK_SECRET || null,
    digitaloceanApiToken: process.env.DIGITALOCEAN_API_TOKEN || null,
    cloudRunnerApiKey: process.env[CLOUD_RUNNER_API_KEY_ENV]?.trim() || null,
    cloudRunnerTemplate: parseCloudRunnerTemplate(process.env[CLOUD_RUNNER_TEMPLATE_ENV]),
    cloudRunnerControlPlaneTag: { name: CLOUD_RUNNER_CONTROL_PLANE_TAG_NAME, value: publicAppUrl },
    // Runtime Droplets call worker API routes directly. Do not fall back to the
    // sandbox proxy/app origin: on Studio that serves the React app outside /api,
    // so cloud-init can receive HTML instead of runner env and silently never
    // heartbeat.
    runtimeControlPlaneUrl: process.env.RUNTIME_CONTROL_PLANE_URL || null,
    runtimeGatewayIps: (process.env.RUNTIME_GATEWAY_IPS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
    runtimeVpcUuid: process.env.RUNTIME_VPC_UUID || null,
    runtimeImageSlug: process.env.RUNTIME_IMAGE_SLUG ?? "ubuntu-24-04-x64",
    runtimeRunnerNetworkMode: process.env.RUNTIME_RUNNER_NETWORK_MODE === "private_vpc" ? "private_vpc" : "tunnel",
    runnerHubUrl: process.env.RUNNER_HUB_URL?.trim() || null,
    runnerHubInternalPort: parseOptionalPositiveIntEnv("RUNNER_HUB_INTERNAL_PORT"),
    embedModel: process.env.RAG_EMBED_MODEL ?? "openai/text-embedding-3-large",
    embedDim: parseIntEnv("RAG_EMBED_DIM", 1536),
    ragMinSimilarity: parseFloatEnv("RAG_MIN_SIMILARITY", 0.78),
    ragEmbedTimeoutMs: parseIntEnv("RAG_EMBED_TIMEOUT_MS", 2000),
    ragTHigh: parseFloatEnv("RAG_T_HIGH", 0.85),
    ragTMid: parseFloatEnv("RAG_T_MID", 0.7),
    // Default OFF (Req 2.3 / §3.5). Flip via RAG_SHORT_PATH_ENABLED=true
    // after PR-B has soaked ≥ 2 weeks and eval data shows T_HIGH actually
    // clears on real briefs. Until then, band=high is routed identically
    // to band=mid (long pipeline + reference injection — PR-B behavior).
    ragShortPathEnabled: process.env.RAG_SHORT_PATH_ENABLED === "true",
    cursorProviderEnabled: cursorProviderEnabled(),
    cursorAdminApiKey: process.env.CURSOR_ADMIN_API_KEY ?? null,
    cursorServiceEmail: process.env.CURSOR_SERVICE_EMAIL ?? null,
    cursorMonthlyCapUsd: cursorMonthlyCapUsd(),
    cursorRoutingEnabled: cursorRoutingEnabled(),
    cursorRouteInIsolatedRuntimes: cursorRouteInIsolatedRuntimes(),
    useVercelSandbox: process.env.USE_VERCEL_SANDBOX === "true",
    vercelToken: process.env.VERCEL_TOKEN ?? null,
    vercelTeamId: process.env.VERCEL_TEAM_ID ?? null,
    vercelProjectId: process.env.VERCEL_PROJECT_ID ?? null,
    vercelOidcToken: process.env.VERCEL_OIDC_TOKEN ?? null,
    sandboxBaseSnapshotId: process.env.SANDBOX_BASE_SNAPSHOT_ID ?? null,
    sandboxProxyPublicBaseUrl: process.env.SANDBOX_PROXY_PUBLIC_BASE_URL ?? null, // e.g. https://worker.example.com
    vercelPublicAppGatewayEnabled: process.env.VERCEL_PUBLIC_APP_GATEWAY_ENABLED === "true",
    cloudflareSaasApiToken: process.env.CLOUDFLARE_SAAS_API_TOKEN || null,
    cloudflareSaasZoneId: process.env.CLOUDFLARE_SAAS_ZONE_ID || null,
    awesomicUrl: resolveAwesomicUrl(process.env.AWESOMIC_URL),
    composioApiKey: readNonEmptyEnv(process.env, "COMPOSIO_API_KEY"),
    composioWebhookSecret: readNonEmptyEnv(process.env, "COMPOSIO_WEBHOOK_SECRET"),
    composioBaseUrl: parseHttpOrigin(process.env.COMPOSIO_BASE_URL, DEFAULT_COMPOSIO_BASE_URL, "COMPOSIO_BASE_URL"),
    appsConnectOrigin: process.env.APPS_CONNECT_ORIGIN?.trim()
      ? parseHttpOrigin(process.env.APPS_CONNECT_ORIGIN, "", "APPS_CONNECT_ORIGIN")
      : null,
    composioCallSurchargeUsd: parseNonNegativeUsdEnv("COMPOSIO_CALL_SURCHARGE_USD"),
  };
}

/**
 * Whether the Cursor agent provider (cursor-agent CLI) may be selected. Single
 * home for the `CURSOR_PROVIDER_ENABLED` env contract so the API boundary gate
 * and the resolved WorkerConfig can't drift. Default OFF.
 */
export function cursorProviderEnabled(): boolean {
  return process.env.CURSOR_PROVIDER_ENABLED === "true";
}

/** Hard monthly Cursor metered-allowance ceiling in USD (default $5,000). Single env home. */
export function cursorMonthlyCapUsd(): number {
  return parseIntEnv("CURSOR_MONTHLY_CAP_USD", 5000);
}

/** Whether Cursor-first routing (spend the Cursor budget before native keys) is
 *  on. Single env home for CURSOR_ROUTING_ENABLED. Default OFF. */
export function cursorRoutingEnabled(): boolean {
  return process.env.CURSOR_ROUTING_ENABLED === "true";
}

/** Whether Cursor-first routing may fire for turns that execute in an isolated
 *  runtime (Vercel microVM / DO droplet), now that cursor-agent is baked into
 *  both and reachable via the /proxy/cursor broker. Single env home for
 *  CURSOR_ROUTE_IN_ISOLATED. Default OFF — opt a runtime in only after the
 *  in-sandbox broker path is verified live there. */
export function cursorRouteInIsolatedRuntimes(): boolean {
  return process.env.CURSOR_ROUTE_IN_ISOLATED === "true";
}

/** Email of the Cursor member/service account Studio's key belongs to. When set
 *  to a dedicated Service Account, the /admin/usage Cursor breakdown restricts to
 *  ITS usage (Studio-only), excluding developers' interactive Cursor-IDE usage;
 *  it is also the set_spend_limit target. Single env home for CURSOR_SERVICE_EMAIL. */
export function cursorServiceEmail(): string | null {
  return process.env.CURSOR_SERVICE_EMAIL ?? null;
}

/** Env var naming the dedicated non-admin release-QA canary user. Unset means no
 *  canary behavior anywhere. Single env home for CANARY_USER_EMAIL. */
export const CANARY_USER_EMAIL_ENV = "CANARY_USER_EMAIL";

/** The canary user's email, trimmed and lower-cased; null when unset. */
export function canaryUserEmail(): string | null {
  return readNonEmptyEnv(process.env, CANARY_USER_EMAIL_ENV)?.toLowerCase() ?? null;
}

/**
 * The one email domain that counts as this operator's staff (`instance-defaults.ts`); empty means
 * nobody is staff. Compared with `===`, never with `endsWith` or `LIKE`: both would match a
 * look-alike such as `evil<domain>`. The Marketplace side owns the same rule and the two must agree.
 */
export const AWESOMIC_STAFF_EMAIL_DOMAIN = instanceDefaults.staffEmailDomain;


/**
 * The internal Marketplace company: Awesomic's own, company #1, for good. Its staff send talent
 * tasks from Studio as themselves. The Studio team that speaks for it is not configured anywhere:
 * it is whichever team holds this company's connection, which only the admin action
 * (`connectInternalMarketplace`) creates. The Marketplace side must name the same company: it
 * resolves its staff only for its own internal company id, and the two must agree.
 */
export const INTERNAL_MARKETPLACE_COMPANY_ID = 1;

/** Whether this Marketplace company is the internal one. Ids arrive as text from the wire and SQL. */
export function isInternalMarketplaceCompany(marketplaceCompanyId: string | number): boolean {
  return String(marketplaceCompanyId) === String(INTERNAL_MARKETPLACE_COMPANY_ID);
}

/**
 * Whether an email belongs to `domain`'s staff: the text after the last `@` must equal the
 * domain exactly (case-insensitive), so `evil<domain>` and `sub.<domain>` are not staff. An empty
 * domain matches nobody.
 */
export function isStaffEmailOfDomain(email: string, domain: string): boolean {
  if (!domain) return false;
  const at = email.lastIndexOf("@");
  if (at < 0) return false;
  return email.slice(at + 1).toLowerCase() === domain.toLowerCase();
}

/** Whether an email belongs to Awesomic's own staff: exactly `AWESOMIC_STAFF_EMAIL_DOMAIN`. */
export function isAwesomicStaffEmail(email: string): boolean {
  return isStaffEmailOfDomain(email, AWESOMIC_STAFF_EMAIL_DOMAIN);
}

export function loadConfig(): WorkerConfig {
  const errors: string[] = [];
  const redisUrl = requireEnv("REDIS_URL", errors);
  const databaseUrl = requireEnv("DATABASE_URL", errors);

  if (errors.length > 0) {
    throw new ConfigError(errors);
  }

  const cfg = withConfigRedaction({
    redisUrl,
    databaseUrl,
    ...buildCommonFields(),
  });

  if (parseWorkerReplicas(process.env[WORKER_REPLICAS_ENV]) === null) {
    throw new Error(`${WORKER_REPLICAS_ENV} must be a positive integer (the number of worker processes)`);
  }
  if (process.env.RUNNER_HUB_INTERNAL_PORT && cfg.runnerHubInternalPort === null) {
    throw new Error("RUNNER_HUB_INTERNAL_PORT must be a positive integer");
  }
  if (cfg.runnerHubUrl) {
    let hubUrl: URL;
    try {
      hubUrl = new URL(cfg.runnerHubUrl);
    } catch {
      throw new Error("RUNNER_HUB_URL must be a valid absolute HTTP URL");
    }
    if ((hubUrl.protocol !== "http:" && hubUrl.protocol !== "https:") || hubUrl.username || hubUrl.password) {
      throw new Error("RUNNER_HUB_URL must be a valid absolute HTTP URL without credentials");
    }
  }
  if (cfg.runnerHubUrl && cfg.runnerHubInternalPort !== null) {
    throw new Error(
      "RUNNER_HUB_URL and RUNNER_HUB_INTERNAL_PORT cannot both be set; a process cannot be both replica and hub",
    );
  }
  // The attestation says this process is the only worker; with several it is false by construction.
  if (cfg.workerReplicas > 1 && providerSubscriptionHostSingleWorkerAttested()) {
    throw new Error(
      `${PROVIDER_SUBSCRIPTION_HOST_SINGLE_WORKER_ATTESTED_ENV}=true contradicts ${WORKER_REPLICAS_ENV}=${cfg.workerReplicas}; unset it before running several workers`,
    );
  }

  if (process.env[PROJECTS_STORAGE_DRIVER_ENV] === "spaces") {
    getRequiredSpacesStorageConfigFromEnv(process.env, `${PROJECTS_STORAGE_DRIVER_ENV}=spaces`);
  }

  if (cfg.useVercelSandbox) {
    if (!cfg.vercelToken && !cfg.vercelOidcToken) {
      throw new Error("USE_VERCEL_SANDBOX=true requires VERCEL_TOKEN or VERCEL_OIDC_TOKEN");
    }
    // The Vercel SDK only reads a token from explicit params and needs all three
    // together — VERCEL_TOKEN alone silently falls back to (failing) OIDC.
    if (cfg.vercelToken && (!cfg.vercelTeamId || !cfg.vercelProjectId)) {
      throw new Error(
        "VERCEL_TOKEN auth also requires VERCEL_TEAM_ID and VERCEL_PROJECT_ID (or use VERCEL_OIDC_TOKEN instead)",
      );
    }
    assertLocalSandboxWorkspaceNamespace();
    if (!cfg.sandboxBaseSnapshotId) {
      throw new Error("USE_VERCEL_SANDBOX=true requires SANDBOX_BASE_SNAPSHOT_ID (run `bun run sandbox:build`)");
    }
    if (!cfg.sandboxProxyPublicBaseUrl) {
      throw new Error("USE_VERCEL_SANDBOX=true requires SANDBOX_PROXY_PUBLIC_BASE_URL (public hostname of worker)");
    }
    // The broker proxy signs per-sandbox tokens with SANDBOX_TOKEN_SECRET. Without
    // a stable secret (see proxy/tokens.ts) it falls back to a per-process random
    // key — so a worker restart mid-turn invalidates every live token (in-sandbox
    // LLM calls 401) and tokens never validate across workers. Require it (≥16
    // chars, matching the signer's minimum) before enabling the sandbox.
    if (!process.env.SANDBOX_TOKEN_SECRET || process.env.SANDBOX_TOKEN_SECRET.length < 16) {
      throw new Error(
        "USE_VERCEL_SANDBOX=true requires SANDBOX_TOKEN_SECRET (≥16 chars, stable across restarts/workers)",
      );
    }
  }

  // Fail closed: enabling the Cursor provider without the Admin API key would
  // leave every Cursor turn uncapped AND untracked — the sweep daemon never
  // constructs (main.ts), the ledger stays empty, and getCursorMonthlySpend
  // reads the empty ledger as $0 so the monthly cap can never trip. Refuse to
  // boot rather than run Cursor with no spend control (mirrors the sandbox/runtime
  // blocks above).
  if (cfg.cursorProviderEnabled && !cfg.cursorAdminApiKey) {
    throw new Error(
      "CURSOR_PROVIDER_ENABLED=true requires CURSOR_ADMIN_API_KEY (allowance/charge reconciliation + the monthly cap); " +
        "without it Cursor turns run uncapped and untracked. Also set CURSOR_SERVICE_EMAIL for the native set_spend_limit backstop.",
    );
  }

  if (cfg.runtimeServersEnabled) {
    const missingRuntimeEnv = [
      ["STRIPE_SECRET_KEY", cfg.stripeSecretKey],
      ["STRIPE_RUNTIME_WEBHOOK_SECRET", cfg.stripeRuntimeWebhookSecret],
      ["DIGITALOCEAN_API_TOKEN", cfg.digitaloceanApiToken],
      ["RUNTIME_CONTROL_PLANE_URL", cfg.runtimeControlPlaneUrl],
      ["RUNTIME_GATEWAY_IPS", cfg.runtimeGatewayIps.length > 0 ? cfg.runtimeGatewayIps.join(",") : null],
      ["RUNTIME_VPC_UUID", cfg.runtimeVpcUuid],
    ]
      .filter(([, value]) => !value)
      .map(([name]) => name);

    if (missingRuntimeEnv.length > 0) {
      throw new Error(
        `RUNTIME_SERVERS_ENABLED=true requires ${missingRuntimeEnv.join(
          ", ",
        )} (fail-closed runtime billing/provisioning readiness)`,
      );
    }

    const runtimeControlPlaneUrlError = validateRuntimeControlPlaneUrl(cfg.runtimeControlPlaneUrl);
    if (runtimeControlPlaneUrlError) throw new Error(runtimeControlPlaneUrlError);
  }

  return cfg;
}

/** Exported for the production deploy's contract test, which writes this value into the worker env. */
export function validateRuntimeControlPlaneUrl(value: string | null): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "RUNTIME_CONTROL_PLANE_URL must be a valid absolute URL";
  }

  const path = url.pathname.replace(/\/+$/, "");
  if (STUDIO_APP_ORIGIN_HOSTS.has(url.hostname) && path !== "/api" && !path.startsWith("/api/")) {
    return "RUNTIME_CONTROL_PLANE_URL for Studio must include /api so runtime Droplets reach worker routes";
  }
  return null;
}

/**
 * Load config with relaxed validation (for testing/development/CLI tools).
 * Does not throw on missing env vars; uses dev-friendly defaults for DB/Redis.
 */
export function loadConfigSafe(): Partial<WorkerConfig> {
  return withConfigRedaction({
    redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
    databaseUrl: process.env.DATABASE_URL ?? "postgresql://worker:worker_dev@localhost:5432/worker_engine",
    ...buildCommonFields(),
  });
}

/**
 * Code-folder rendering mode for `file_folder` imports (Feature 08).
 *
 * Read at call-time (NOT module load) so tests can flip via
 * `process.env.IMPORTS_CODE_FOLDER_MODE` between cases. The other config
 * fields above are load-time because they're loaded once during boot;
 * this one is per-call by design — keeping it on `loadConfig()` would
 * break the existing test contract that mutates env per `it()` block.
 *
 *   - "tokens" (default) — design-language extractor (Solution-A).
 *   - "inline" — emergency revert to legacy byte-inliner.
 *   - "both"  — render both for side-by-side dogfood; only the chosen
 *               output ships, the other is logged.
 */
export type CodeFolderMode = "inline" | "tokens" | "both";

export function getCodeFolderMode(): CodeFolderMode {
  const raw = (process.env.IMPORTS_CODE_FOLDER_MODE ?? "").toLowerCase();
  if (raw === "inline") return "inline";
  if (raw === "both") return "both";
  return "tokens";
}
