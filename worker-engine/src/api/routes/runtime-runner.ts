import type { RateLimiter } from "@/api/middleware/rate-limit.ts";
import { preAuthClientIp } from "@/api/pre-auth-mutation-rate-limit.ts";
import { readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { captureWorkerIssue } from "@/monitoring/sentry.ts";
import { PROJECT_RUNTIME_TARGET_CLOUD_RUNNER, readProjectRuntimeTarget } from "@/projects/project-runtime-target.ts";
import {
  type FilesystemConfinementReadiness,
  parseFilesystemConfinementReadiness,
} from "@/runtime/filesystem-confinement-readiness.ts";
import {
  buildRuntimeMcpBundleSet,
  RUNTIME_MCP_BUNDLE_FILES,
  RUNTIME_MCP_BUNDLE_SET_FORMAT_V1,
  RUNTIME_MCP_BUNDLE_SET_FORMAT_V2,
  RUNTIME_MCP_BUNDLE_SET_SERVER_PARAM,
  type RuntimeMcpBundleCompanionFile,
  type RuntimeMcpBundleId,
  type RuntimeMcpBundleSetFormat,
  runtimeMcpBundleSetFormat,
} from "@/runtime/mcp-bundle-set.ts";
import {
  RUNNER_BUNDLE_FORMAT_MCP_APP_RUNTIME,
  RUNTIME_MCP_BUNDLE_TOKEN_ENV,
  RUNTIME_RUNNER_BOOTSTRAP_TOKEN_TTL_MS,
  RUNTIME_RUNNER_HEARTBEAT_TOKEN_TTL_MS,
  RUNTIME_RUNNER_VERSION,
  runnerSupportsHeartbeatTokenRotation,
} from "@/runtime/runner-bootstrap.ts";
import { resolveRunnerCommandAuthority } from "@/runtime/runner-command-authority.ts";
import { serializeRunnerFilesystemPolicyAuthority } from "@/runtime/runner-filesystem-policy.ts";
import { RUNNER_HEARTBEAT_TOKEN_FIELD, shouldRotateRunnerHeartbeatToken } from "@/runtime/runner-heartbeat-token.ts";
import {
  type RuntimeRunnerTunnelBroker,
  runnerTunnelUrl,
  serverIdFromRunnerTunnelUrl,
} from "@/runtime/runner-tunnel.ts";
import type { RuntimeEventStore } from "@/runtime/runtime-event-store.ts";
import type { RuntimeServerStore } from "@/runtime/runtime-server-store.ts";
import type {
  RuntimeTokenStore,
  VerifyRuntimeTokenInput,
  VerifyRuntimeTokenResult,
} from "@/runtime/runtime-token-store.ts";
import {
  APP_RUNTIME_MCP_READY_KEY,
  CLOUD_RUNNER_NAME,
  FILESYSTEM_CONFINEMENT_READINESS_KEY,
  isRuntimeTokenAudience,
  parseRuntimeMcpBundleReadiness,
  RUNTIME_MCP_BUNDLES_READY_KEY,
  RUNTIME_PROVIDER_CLOUD_RUNNER,
  RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT,
  RUNTIME_TOKEN_AUDIENCE_RUNNER_PROVISION,
  STUDIO_DOCS_MCP_READY_KEY,
} from "@/runtime/runtime-wire.ts";
import type { CloudRunnerServerRetirer } from "@/sandbox/cloud-runner/runner-lane-composition.ts";
import { RUNTIME_RUNNER_PORT } from "@/sandbox/digitalocean/firewall-policy.ts";
import {
  type AppRuntimeProvisioningAuthority,
  parseAppRuntimeProvisioningAuthority,
} from "@/sandbox/digitalocean/runner-rpc.ts";
import { ValidationError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";

const BEARER_RE = /^Bearer\s+(.+)$/i;
const RUNNER_DAEMON_ENTRYPOINT = new URL("../../runtime/runner-daemon.ts", import.meta.url).pathname;
// The SAME standalone entrypoint the Vercel snapshot builder bakes into
// /opt/somic-mcp (sandbox/image/snapshot-builder.ts) — droplets fetch it at
// bootstrap instead of receiving a snapshot. Not the host's mcp-app-runtime.ts:
// that one carries the in-process lifecycle graph, too large for the bundle bound.
const MCP_APP_RUNTIME_ENTRYPOINT = new URL("../../tools/mcp-app-runtime-client.ts", import.meta.url).pathname;
const MCP_STUDIO_DOCS_ENTRYPOINT = new URL("../../tools/mcp-studio-docs.ts", import.meta.url).pathname;
const RUNNER_ENV_FORMAT = "env";
let runnerBundlePromise: Promise<string> | null = null;
let mcpAppRuntimeBundlePromise: Promise<string> | null = null;
let mcpBundleSourcesPromise: Promise<{
  sources: Parameters<typeof buildRuntimeMcpBundleSet>[1];
  companions: Parameters<typeof buildRuntimeMcpBundleSet>[2];
}> | null = null;
const log = createLogger("runtime-runner-route");
/**
 * One Sentry Issue for every MCP bundle the route could not serve. Cloud-init
 * treats that fetch as optional, so without an Issue the only trace is a log
 * line while each new DigitalOcean runtime boots without the tools.
 */
const RUNTIME_MCP_BUNDLE_FAILED_MESSAGE =
  "runtime MCP bundle build failed; new DigitalOcean runtimes boot without the bundled MCP tools";

export interface RuntimeRunnerRouteDeps {
  pool: PgPool;
  serverStore: RuntimeServerStore;
  eventStore: RuntimeEventStore;
  tokenStore: RuntimeTokenStore;
  tunnelBroker?: RuntimeRunnerTunnelBroker;
  retireCloudRunnerServer?: CloudRunnerServerRetirer;
  runnerProtocolLimiter: { verified: RateLimiter; unverified: RateLimiter };
}

async function queueNeverAdmittedRetirementRetry(pool: PgPool, serverId: string): Promise<boolean> {
  const queued = await pool.query(
    `UPDATE runtime_servers SET status = 'deleting', updated_at = NOW()
      WHERE id = $1 AND provider = '${RUNTIME_PROVIDER_CLOUD_RUNNER}' AND status = 'bootstrapping'
        AND runner_url IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM runtime_server_project_attachments
           WHERE runtime_server_id = $1 AND status = 'active'
        )
      RETURNING id`,
    [serverId],
  );
  return Boolean(queued.rowCount);
}

function bearerToken(req: Request): string | null {
  return BEARER_RE.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
}

async function chargeUnverifiedRunner(req: Request, deps: RuntimeRunnerRouteDeps): Promise<Response | null> {
  return (await deps.runnerProtocolLimiter.unverified.check(preAuthClientIp(req))) ?? null;
}

async function chargeVerifiedRunner(serverId: string, deps: RuntimeRunnerRouteDeps): Promise<Response | null> {
  return (await deps.runnerProtocolLimiter.verified.check(serverId)) ?? null;
}

async function verifyRuntimeRunnerToken(
  deps: RuntimeRunnerRouteDeps,
  input: VerifyRuntimeTokenInput,
): Promise<VerifyRuntimeTokenResult> {
  const verified = await deps.tokenStore.verify(input);
  if (verified.ok && verified.firstUse && input.audience === RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT) {
    await deps.tokenStore.revokeOlderHeartbeatTokens({
      serverId: verified.serverId,
      keepTokenId: verified.tokenId,
    });
  }
  return verified;
}

function optionalString(body: Record<string, unknown>, key: string): string | null {
  const raw = body[key];
  if (raw == null || raw === "") return null;
  if (typeof raw !== "string") throw new ValidationError(`${key} must be a string`);
  const value = raw.trim();
  return value.length > 0 ? value : null;
}

/**
 * Validate a runner-advertised runner_url and BIND it to the authenticated
 * server, so a runner can never register another tenant's tunnel id or point
 * the worker at an arbitrary host in the VPC:
 *  - tunnel URL  → the embedded server id MUST equal the token's server id
 *    (else a runner could poison its own row with `tunnel://<victim>` and get
 *    preview traffic misrouted to the victim's Droplet).
 *  - private-IP URL (private_vpc mode) → host MUST equal THIS server's own
 *    `private_ipv4` and the port MUST be the fixed runner port (else a runner
 *    could redirect preview/token traffic to any 10.0.0.0/8 host it names).
 */
function runtimeRunnerUrl(
  raw: string | null,
  expectedServerId: string,
  expectedPrivateIpv4: string | null,
): string | null {
  if (!raw) return null;
  const tunnelId = serverIdFromRunnerTunnelUrl(raw);
  if (tunnelId) {
    if (tunnelId !== expectedServerId) {
      throw new ValidationError("runner_url tunnel id must match this server");
    }
    return raw;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError("runner_url must be a tunnel URL or an http URL on the private runtime VPC");
  }
  if (url.protocol !== "http:" || !expectedPrivateIpv4 || url.hostname !== expectedPrivateIpv4) {
    throw new ValidationError("runner_url must be a tunnel URL or this server's private VPC address");
  }
  if (url.port !== String(RUNTIME_RUNNER_PORT)) {
    throw new ValidationError(`runner_url must use the runner port ${RUNTIME_RUNNER_PORT}`);
  }
  return url.origin;
}

async function runnerBundle(): Promise<string> {
  runnerBundlePromise ??= Bun.build({
    entrypoints: [RUNNER_DAEMON_ENTRYPOINT],
    format: "esm",
    target: "bun",
    minify: false,
  }).then(async (built) => {
    const output = built.outputs[0];
    if (!output || !built.success) throw new Error("runner bundle build failed");
    return output.text();
  });
  return runnerBundlePromise;
}

/** worker-engine/ root — `bun build`'s cwd so the tsconfig `@/` alias resolves. */
const WORKER_ROOT = new URL("../../../", import.meta.url).pathname;
const MCP_BUNDLE_BUILD_TIMEOUT_MS = 120_000;

/**
 * Built in a CLEAN SUBPROCESS, unlike the in-process runner daemon build above:
 * the worker loads @sentry/bun, whose OpenTelemetry module instrumentation makes
 * an in-process Bun.build fail with "Unexpected reading file" on the otel ESM
 * files this entrypoint's graph pulls in (the daemon's small relative-import
 * graph never touches them). A child `bun build` has no instrumentation loaded.
 * Minimal env on purpose — the build needs no worker secrets.
 */
async function buildMcpBundleSource(
  entrypoint: string,
  label: string,
  external: readonly string[] = [],
): Promise<string> {
  const proc = Bun.spawn(
    [
      process.execPath,
      "build",
      entrypoint,
      "--format=esm",
      "--target=bun",
      "--minify",
      ...external.map((name) => `--external=${name}`),
    ],
    {
      cwd: WORKER_ROOT,
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
        ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const timer = setTimeout(() => proc.kill(), MCP_BUNDLE_BUILD_TIMEOUT_MS);
  timer.unref?.();
  try {
    const [source, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0 || source.length === 0) {
      throw new Error(`${label} mcp bundle build failed (exit ${exitCode}): ${stderr.slice(0, 2000)}`);
    }
    return source;
  } finally {
    clearTimeout(timer);
  }
}

async function mcpAppRuntimeBundle(): Promise<string> {
  mcpAppRuntimeBundlePromise ??= buildMcpBundleSource(MCP_APP_RUNTIME_ENTRYPOINT, "app_runtime").catch(
    (error: unknown) => {
      // Do not memoize a transient failure: a cached rejection would 500 every
      // future droplet bootstrap until the worker restarts.
      mcpAppRuntimeBundlePromise = null;
      throw error;
    },
  );
  return mcpAppRuntimeBundlePromise;
}

const MCP_BUNDLE_ENTRYPOINTS: Record<RuntimeMcpBundleId, string> = {
  app_runtime: MCP_APP_RUNTIME_ENTRYPOINT,
  studio_docs: MCP_STUDIO_DOCS_ENTRYPOINT,
  project_files: new URL("../../tools/mcp-project-files-client.ts", import.meta.url).pathname,
  quality: new URL("../../tools/mcp-quality.ts", import.meta.url).pathname,
  imagegen: new URL("../../tools/mcp-imagegen.ts", import.meta.url).pathname,
  browser: new URL("../../tools/mcp-browser.ts", import.meta.url).pathname,
};

const MCP_BUNDLE_COMPANION_SOURCES: Record<RuntimeMcpBundleCompanionFile, string> = {
  "anchored-image-write.py": new URL("../../tools/imagegen/anchored-image-write.py", import.meta.url).pathname,
};

async function mcpBundleSources(): Promise<{
  sources: Parameters<typeof buildRuntimeMcpBundleSet>[1];
  companions: Parameters<typeof buildRuntimeMcpBundleSet>[2];
}> {
  mcpBundleSourcesPromise ??= Promise.all(
    RUNTIME_MCP_BUNDLE_FILES.map(
      async ({ id, external }) => [id, await buildMcpBundleSource(MCP_BUNDLE_ENTRYPOINTS[id], id, external)] as const,
    ),
  )
    .then(async (built) => {
      const companions = Object.fromEntries(
        await Promise.all(
          Object.entries(MCP_BUNDLE_COMPANION_SOURCES).map(
            async ([file, path]) => [file, await Bun.file(path).text()] as const,
          ),
        ),
      ) as Parameters<typeof buildRuntimeMcpBundleSet>[2];
      return {
        sources: Object.fromEntries(built) as Parameters<typeof buildRuntimeMcpBundleSet>[1],
        companions,
      };
    })
    .catch((error: unknown) => {
      mcpBundleSourcesPromise = null;
      throw error;
    });
  return mcpBundleSourcesPromise;
}

async function mcpBundleSet(format: RuntimeMcpBundleSetFormat): Promise<Uint8Array> {
  const { sources, companions } = await mcpBundleSources();
  return buildRuntimeMcpBundleSet(format, sources, companions);
}

async function mcpBundleSetResponse(format: RuntimeMcpBundleSetFormat): Promise<Response> {
  let bundleSet: Uint8Array;
  try {
    bundleSet = await mcpBundleSet(format);
  } catch (error) {
    // Same operator signal for the v14+ bundle set: the droplet boots
    // without app_runtime and studio_docs tools. The error names the
    // bundle and the bound it broke (runtime/mcp-bundle-set.ts).
    log.error("MCP bundle set build failed", { error: String(error) });
    captureWorkerIssue(
      RUNTIME_MCP_BUNDLE_FAILED_MESSAGE,
      { format },
      {
        error: String(error),
      },
    );
    return Response.json({ error: "mcp bundle set build failed" }, { status: 500 });
  }
  const responseBody = new Uint8Array(bundleSet.byteLength);
  responseBody.set(bundleSet);
  return new Response(responseBody.buffer, {
    headers: {
      "content-type": "application/x-tar",
      "content-length": String(bundleSet.byteLength),
      "cache-control": "no-store",
    },
  });
}

export function createRuntimeRunnerHandlers(deps: RuntimeRunnerRouteDeps) {
  return {
    async handleHeartbeat(req: Request): Promise<Response> {
      const token = bearerToken(req);
      if (!token) {
        return Response.json({ error: "missing token" }, { status: 401 });
      }

      const verified = await verifyRuntimeRunnerToken(deps, {
        token,
        audience: RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT,
        sessionId: null,
      });
      if (!verified.ok) {
        const limited = await chargeUnverifiedRunner(req, deps);
        return limited ?? Response.json({ error: "invalid token", reason: verified.reason }, { status: 401 });
      }
      const heartbeatLimited = await chargeVerifiedRunner(verified.serverId, deps);
      if (heartbeatLimited) return heartbeatLimited;
      // Safety net for a worker that crashed after recording first use but
      // before revoking the predecessor. Charge the verified budget before
      // this idempotent write so rejected heartbeats stay read-only.
      await deps.tokenStore.revokeOlderHeartbeatTokens({
        serverId: verified.serverId,
        keepTokenId: verified.tokenId,
      });

      // Load the row first: the runner_url validation must be bound to THIS
      // server's own id + private IP (see runtimeRunnerUrl), so we need the row
      // before we accept anything the runner advertised.
      const current = await deps.serverStore.getServer(verified.serverId);
      if (!current) return Response.json({ error: "server not found" }, { status: 404 });
      if (
        current.provider === RUNTIME_PROVIDER_CLOUD_RUNNER &&
        current.status !== "bootstrapping" &&
        current.status !== "active"
      ) {
        return Response.json({ error: `${CLOUD_RUNNER_NAME} server is not accepting heartbeats` }, { status: 409 });
      }
      if (
        current.provider === RUNTIME_PROVIDER_CLOUD_RUNNER &&
        (await readProjectRuntimeTarget(deps.pool, current.project_id)) !== PROJECT_RUNTIME_TARGET_CLOUD_RUNNER
      ) {
        let retirementOutcome = "unavailable";
        try {
          const retired = await deps.retireCloudRunnerServer?.(current.id);
          retirementOutcome = retired?.outcome ?? "unavailable";
          if (retired && retired.outcome !== "kept") {
            return Response.json({ error: `project is not assigned to ${CLOUD_RUNNER_NAME}` }, { status: 409 });
          }
        } catch (error) {
          retirementOutcome = "failed";
          log.error(`refused ${RUNTIME_PROVIDER_CLOUD_RUNNER} heartbeat retirement failed`, {
            server_id: current.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        try {
          const queued = await queueNeverAdmittedRetirementRetry(deps.pool, current.id);
          log.warn(
            queued
              ? `refused ${RUNTIME_PROVIDER_CLOUD_RUNNER} heartbeat retirement queued for retry`
              : `refused ${RUNTIME_PROVIDER_CLOUD_RUNNER} heartbeat was not eligible for the never-admitted retry queue`,
            { server_id: current.id, outcome: retirementOutcome },
          );
        } catch (queueError) {
          log.error(`refused ${RUNTIME_PROVIDER_CLOUD_RUNNER} heartbeat retirement retry could not be queued`, {
            server_id: current.id,
            error: queueError instanceof Error ? queueError.message : String(queueError),
          });
        }
        return Response.json({ error: `project is not assigned to ${CLOUD_RUNNER_NAME}` }, { status: 409 });
      }

      const body = (await readJsonBody<Record<string, unknown>>(req).catch(() => ({}))) as Record<string, unknown>;
      let runnerUrl: string | null;
      try {
        runnerUrl = runtimeRunnerUrl(
          optionalString(body, "runner_url") ?? optionalString(body, "runnerUrl"),
          verified.serverId,
          current.private_ipv4,
        );
      } catch (error) {
        if (error instanceof ValidationError) return Response.json({ error: error.message }, { status: 400 });
        throw error;
      }
      const runnerVersion = optionalString(body, "runner_version") ?? optionalString(body, "runnerVersion");
      const bootstrapVersion = optionalString(body, "bootstrap_version") ?? optionalString(body, "bootstrapVersion");
      // Only the daemon sends this (snake-case constant); a boolean, so parse it
      // as one and leave it null when absent (legacy daemon) so the persisted
      // value is not wiped. Null = "not reported", persisted merge leaves prior.
      const appRuntimeMcpReady =
        typeof body[APP_RUNTIME_MCP_READY_KEY] === "boolean" ? (body[APP_RUNTIME_MCP_READY_KEY] as boolean) : null;
      const studioDocsMcpReady =
        typeof body[STUDIO_DOCS_MCP_READY_KEY] === "boolean" ? (body[STUDIO_DOCS_MCP_READY_KEY] as boolean) : null;
      const mcpBundlesReady = parseRuntimeMcpBundleReadiness(body[RUNTIME_MCP_BUNDLES_READY_KEY]);
      let filesystemConfinementReadiness: FilesystemConfinementReadiness | null = null;
      if (body[FILESYSTEM_CONFINEMENT_READINESS_KEY] !== undefined) {
        try {
          filesystemConfinementReadiness = parseFilesystemConfinementReadiness(
            body[FILESYSTEM_CONFINEMENT_READINESS_KEY],
          );
        } catch {
          return Response.json({ error: "invalid filesystem confinement readiness attestation" }, { status: 400 });
        }
      }

      // Records metadata AND atomically promotes bootstrapping→active (clearing
      // the provision lease in the same UPDATE) — no bootstrapping+NULL-lease
      // window for the reaper to re-claim.
      const result = await deps.serverStore.recordRunnerHeartbeat({
        serverId: verified.serverId,
        runnerUrl,
        runnerVersion,
        bootstrapVersion,
        appRuntimeMcpReady,
        studioDocsMcpReady,
        mcpBundlesReady,
        filesystemConfinementReadiness,
      });
      if (!result) {
        return current.provider === RUNTIME_PROVIDER_CLOUD_RUNNER
          ? Response.json({ error: `${CLOUD_RUNNER_NAME} server is not accepting heartbeats` }, { status: 409 })
          : Response.json({ error: "server not found" }, { status: 404 });
      }
      const { server, activated } = result;

      await deps.eventStore.append({
        serverId: server.id,
        type: "runner_registered",
        payload: {
          runner_url: runnerUrl,
          runner_version: runnerVersion,
          bootstrap_version: bootstrapVersion,
          [APP_RUNTIME_MCP_READY_KEY]: appRuntimeMcpReady,
          [STUDIO_DOCS_MCP_READY_KEY]: studioDocsMcpReady,
          [RUNTIME_MCP_BUNDLES_READY_KEY]: mcpBundlesReady,
          [FILESYSTEM_CONFINEMENT_READINESS_KEY]: filesystemConfinementReadiness,
        },
      });

      if (activated || server.status === "active") {
        const attach = await deps.serverStore.attachServerToProject({
          serverId: server.id,
          projectId: server.project_id,
        });
        if ("attachment" in attach) {
          await deps.eventStore.append({
            serverId: server.id,
            type: "app_attached",
            payload: { project_id: server.project_id },
          });
        }
      }

      const rotated =
        verified.expiresAt &&
        runnerSupportsHeartbeatTokenRotation(runnerVersion) &&
        shouldRotateRunnerHeartbeatToken({
          expiresAtMs: verified.expiresAt.getTime(),
          nowMs: Date.now(),
          ttlMs: RUNTIME_RUNNER_HEARTBEAT_TOKEN_TTL_MS,
        })
          ? await deps.tokenStore.issueHeartbeatSuccessor({
              predecessorTokenId: verified.tokenId,
              teamId: verified.teamId,
              serverId: verified.serverId,
              projectId: verified.projectId,
              ttlMs: RUNTIME_RUNNER_HEARTBEAT_TOKEN_TTL_MS,
            })
          : null;

      return Response.json({
        ok: true,
        server_id: server.id,
        activated,
        ...(rotated ? { [RUNNER_HEARTBEAT_TOKEN_FIELD]: rotated.token } : {}),
      });
    },

    async handleVerify(req: Request): Promise<Response> {
      const token = bearerToken(req);
      if (!token) {
        return Response.json({ ok: false, reason: "missing_token" }, { status: 401 });
      }

      const body = (await readJsonBody<Record<string, unknown>>(req).catch(() => ({}))) as Record<string, unknown>;
      const audience = body.audience;
      if (!isRuntimeTokenAudience(audience)) {
        const limited = await chargeUnverifiedRunner(req, deps);
        return limited ?? Response.json({ ok: false, reason: "invalid_audience" }, { status: 400 });
      }
      if (audience === "runner.command") {
        const scoped = await deps.tokenStore.verifyRunnerCommand?.({ token });
        if (scoped?.ok) {
          const limited = await chargeVerifiedRunner(scoped.serverId, deps);
          if (limited) return limited;
          const authority = await resolveRunnerCommandAuthority(deps.pool, scoped);
          if (!authority) return Response.json({ ok: false, reason: "scope_mismatch" }, { status: 401 });
          return Response.json({
            ok: true,
            filesystem_policy_authority: serializeRunnerFilesystemPolicyAuthority(authority),
          });
        }
        const unscoped = await verifyRuntimeRunnerToken(deps, { token, audience, sessionId: null });
        if (!unscoped.ok) {
          const limited = await chargeUnverifiedRunner(req, deps);
          return limited ?? Response.json({ ok: false, reason: unscoped.reason }, { status: 401 });
        }
        const limited = await chargeVerifiedRunner(unscoped.serverId, deps);
        if (limited) return limited;
        return Response.json({ ok: true });
      }
      if (audience === RUNTIME_TOKEN_AUDIENCE_RUNNER_PROVISION) {
        let authority: AppRuntimeProvisioningAuthority;
        try {
          authority = parseAppRuntimeProvisioningAuthority({
            project_id: body.project_id,
            session_id: body.session_id,
          });
        } catch {
          const limited = await chargeUnverifiedRunner(req, deps);
          return limited ?? Response.json({ ok: false, reason: "scope_mismatch" }, { status: 401 });
        }
        const scoped = await deps.tokenStore.verifyAndConsumeRunnerProvisioning?.({
          token,
          projectId: authority.projectId,
          sessionId: authority.sessionId,
        });
        if (!scoped?.ok) {
          const limited = await chargeUnverifiedRunner(req, deps);
          return limited ?? Response.json({ ok: false, reason: scoped?.reason ?? "not_found" }, { status: 401 });
        }
        const limited = await chargeVerifiedRunner(scoped.serverId, deps);
        if (limited) return limited;
        const resolved = await resolveRunnerCommandAuthority(deps.pool, scoped);
        if (!resolved || resolved.projectId !== authority.projectId || resolved.sessionId !== authority.sessionId) {
          return Response.json({ ok: false, reason: "scope_mismatch" }, { status: 401 });
        }
        return Response.json({
          ok: true,
          filesystem_policy_authority: serializeRunnerFilesystemPolicyAuthority(resolved),
        });
      }
      const verified = await verifyRuntimeRunnerToken(deps, { token, audience, sessionId: null });
      if (!verified.ok) {
        const limited = await chargeUnverifiedRunner(req, deps);
        return limited ?? Response.json({ ok: false, reason: verified.reason }, { status: 401 });
      }
      const limited = await chargeVerifiedRunner(verified.serverId, deps);
      if (limited) return limited;
      // Minimal response on this PUBLIC token-verification endpoint: the only
      // preview.route caller reads `ok` alone. Never echo team_id / project_id
      // for shareable preview tokens. runner.command above is session-scoped
      // and receives only the exact confinement authority the runner enforces.
      return Response.json({ ok: true });
    },

    async handleBundle(req: Request): Promise<Response> {
      const token = bearerToken(req);
      if (!token) return Response.json({ error: "missing token" }, { status: 401 });
      const url = new URL(req.url);
      const bundleFormat = url.searchParams.get("format");
      // Every format not named here is the daemon bundle: older cloud-init builds fetch it with no `format`.
      const isDaemonBundle =
        bundleFormat !== RUNNER_ENV_FORMAT &&
        bundleFormat !== RUNNER_BUNDLE_FORMAT_MCP_APP_RUNTIME &&
        bundleFormat !== RUNTIME_MCP_BUNDLE_SET_FORMAT_V1 &&
        bundleFormat !== RUNTIME_MCP_BUNDLE_SET_FORMAT_V2;
      if (isDaemonBundle) {
        const input = {
          token,
          audience: RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT,
          sessionId: null,
        } as const;
        // Read-only pre-check: the consume below is this token's only real use.
        const preverified = await deps.tokenStore.verify({ ...input, touch: false });
        if (!preverified.ok) {
          return Response.json({ error: "invalid token", reason: preverified.reason }, { status: 401 });
        }
        let bundle: string;
        try {
          bundle = await runnerBundle();
        } catch {
          runnerBundlePromise = null;
          return Response.json({ error: "runner bundle build failed" }, { status: 500 });
        }
        const consumed = await deps.tokenStore.verifyAndConsume(input);
        if (!consumed.ok) {
          return Response.json({ error: "invalid token", reason: consumed.reason }, { status: 401 });
        }
        return new Response(bundle, {
          headers: {
            "content-type": "application/javascript; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }
      // One-shot fetch (cloud-init calls this exactly once per token): consume
      // atomically so two near-simultaneous requests with the same leaked
      // token can't both succeed before either commits a revoke.
      const verified = await deps.tokenStore.verifyAndConsume({
        token,
        audience: RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT,
        sessionId: null,
      });
      if (!verified.ok) return Response.json({ error: "invalid token", reason: verified.reason }, { status: 401 });
      if (url.searchParams.get("format") === RUNNER_ENV_FORMAT) {
        const heartbeat = await deps.tokenStore.issue({
          audience: RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT,
          teamId: verified.teamId,
          serverId: verified.serverId,
          projectId: verified.projectId,
          ttlMs: RUNTIME_RUNNER_HEARTBEAT_TOKEN_TTL_MS,
        });
        // Deliberately the runner.heartbeat audience, NOT a separate bundle
        // audience: handleBundle itself verifies runner.heartbeat (above), so the
        // env name RUNTIME_BUNDLE_TOKEN reflects the token's USE (the runner's
        // next one-shot bundle re-fetch), not a distinct audience. Renaming the
        // audience would break every provisioned runner's re-fetch path.
        const bundle = await deps.tokenStore.issue({
          audience: RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT,
          teamId: verified.teamId,
          serverId: verified.serverId,
          projectId: verified.projectId,
          ttlMs: RUNTIME_RUNNER_BOOTSTRAP_TOKEN_TTL_MS,
        });
        // One-shot token for cloud-init's app_runtime MCP bundle fetch
        // (?format=mcp-app-runtime). Same runner.heartbeat audience dual-use as
        // RUNTIME_BUNDLE_TOKEN above; a separate token because handleBundle
        // consumes atomically, so daemon + MCP fetches each need their own.
        const mcpBundle = await deps.tokenStore.issue({
          audience: RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT,
          teamId: verified.teamId,
          serverId: verified.serverId,
          projectId: verified.projectId,
          ttlMs: RUNTIME_RUNNER_BOOTSTRAP_TOKEN_TTL_MS,
        });
        return new Response(
          `RUNTIME_HEARTBEAT_TOKEN=${heartbeat.token}\nRUNTIME_BUNDLE_TOKEN=${bundle.token}\n${RUNTIME_MCP_BUNDLE_TOKEN_ENV}=${mcpBundle.token}\nRUNTIME_RUNNER_URL=${runnerTunnelUrl(verified.serverId)}\nRUNTIME_RUNNER_VERSION=${RUNTIME_RUNNER_VERSION}\n`,
          {
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "cache-control": "no-store",
            },
          },
        );
      }
      if (url.searchParams.get("format") === RUNNER_BUNDLE_FORMAT_MCP_APP_RUNTIME) {
        let mcpBundleSource: string;
        try {
          mcpBundleSource = await mcpAppRuntimeBundle();
        } catch (error) {
          // Operator signal: a failed build here means every NEW droplet boots
          // without app_runtime tools (cloud-init treats it fail-open).
          log.error("app_runtime mcp bundle build failed", { error: String(error) });
          captureWorkerIssue(
            RUNTIME_MCP_BUNDLE_FAILED_MESSAGE,
            { format: RUNNER_BUNDLE_FORMAT_MCP_APP_RUNTIME },
            {
              error: String(error),
            },
          );
          return Response.json({ error: "App runtime MCP bundle build failed" }, { status: 500 });
        }
        return new Response(mcpBundleSource, {
          headers: {
            "content-type": "application/javascript; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }
      const bundleSetFormat = runtimeMcpBundleSetFormat(url.searchParams.get("format"));
      if (bundleSetFormat) return mcpBundleSetResponse(bundleSetFormat);
      throw new Error("unreachable runner bundle format");
    },

    /**
     * SECURITY BOUNDARY: the worker's cloud runner bundle recovery re-fetches the MCP bundle set
     * with the runner's own live heartbeat token. Verified for that one server, never
     * consumed, nothing minted or extended, and only the non-secret bundle tar is returned.
     * Its own path (not a flag on `handleBundle`) so an older control plane answers 404
     * instead of consuming the live token as a one-shot boot fetch.
     */
    async handleMcpBundleSetRecovery(req: Request): Promise<Response> {
      const token = bearerToken(req);
      if (!token) return Response.json({ error: "missing token" }, { status: 401 });
      const url = new URL(req.url);
      const format = runtimeMcpBundleSetFormat(url.searchParams.get("format"));
      if (!format) return Response.json({ error: "only the MCP bundle set is served here" }, { status: 400 });
      const serverId = url.searchParams.get(RUNTIME_MCP_BUNDLE_SET_SERVER_PARAM);
      if (!serverId) return Response.json({ error: "missing server id" }, { status: 400 });
      const verified = await deps.tokenStore.verify({
        token,
        audience: RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT,
        serverId,
        sessionId: null,
        touch: false,
      });
      if (!verified.ok) {
        const limited = await chargeUnverifiedRunner(req, deps);
        return limited ?? Response.json({ error: "invalid token", reason: verified.reason }, { status: 401 });
      }
      const limited = await chargeVerifiedRunner(verified.serverId, deps);
      if (limited) return limited;
      return mcpBundleSetResponse(format);
    },

    async handleTunnelPoll(req: Request): Promise<Response> {
      if (!deps.tunnelBroker) return Response.json({ error: "runner tunnel unavailable" }, { status: 503 });
      const token = bearerToken(req);
      if (!token) {
        return Response.json({ error: "missing token" }, { status: 401 });
      }
      const verified = await verifyRuntimeRunnerToken(deps, {
        token,
        audience: RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT,
        sessionId: null,
      });
      if (!verified.ok) {
        const limited = await chargeUnverifiedRunner(req, deps);
        if (limited) return limited;
        log.warn("runner tunnel poll rejected", { reason: verified.reason });
        return Response.json({ error: "invalid token", reason: verified.reason }, { status: 401 });
      }
      const pollLimited = await chargeVerifiedRunner(verified.serverId, deps);
      if (pollLimited) return pollLimited;
      // The shipped daemon backs off non-OK polls for two seconds. A 204 here
      // would make all three loops spin while the provider finishes sleeping.
      if (deps.tunnelBroker.isSleeping(verified.serverId)) {
        return Response.json({ error: "runner sleeping" }, { status: 503 });
      }
      const next = await deps.tunnelBroker.poll(verified.serverId);
      if (!next) return new Response(null, { status: 204 });
      log.info("runner tunnel poll returned work", {
        server_id: verified.serverId,
        request_id: next.id,
        kind: next.kind,
      });
      return Response.json(next);
    },

    async handleTunnelComplete(req: Request): Promise<Response> {
      if (!deps.tunnelBroker) return Response.json({ error: "runner tunnel unavailable" }, { status: 503 });
      const token = bearerToken(req);
      if (!token) {
        return Response.json({ error: "missing token" }, { status: 401 });
      }
      const verified = await verifyRuntimeRunnerToken(deps, {
        token,
        audience: RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT,
        sessionId: null,
      });
      if (!verified.ok) {
        const limited = await chargeUnverifiedRunner(req, deps);
        if (limited) return limited;
        log.warn("runner tunnel complete rejected", { reason: verified.reason });
        return Response.json({ error: "invalid token", reason: verified.reason }, { status: 401 });
      }
      const completeLimited = await chargeVerifiedRunner(verified.serverId, deps);
      if (completeLimited) return completeLimited;
      const body = (await readJsonBody<Record<string, unknown>>(req).catch(() => ({}))) as Record<string, unknown>;
      const id = typeof body.id === "string" ? body.id : "";
      if (!id) return Response.json({ error: "id required" }, { status: 400 });
      const completed = deps.tunnelBroker.complete(verified.serverId, {
        id,
        ok: body.ok === true,
        result: body.result,
        error: typeof body.error === "string" ? body.error : undefined,
        status: typeof body.status === "number" ? body.status : undefined,
        headers:
          body.headers && typeof body.headers === "object" ? (body.headers as Record<string, string>) : undefined,
        setCookie: Array.isArray(body.set_cookie)
          ? body.set_cookie.filter((c): c is string => typeof c === "string")
          : undefined,
        bodyBase64: typeof body.body_base64 === "string" ? body.body_base64 : undefined,
      });
      log.info("runner tunnel complete received", { server_id: verified.serverId, request_id: id, completed });
      return Response.json({ ok: completed });
    },
  };
}
