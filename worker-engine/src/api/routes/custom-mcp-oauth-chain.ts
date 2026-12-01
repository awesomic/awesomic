import type { OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import {
  accessExpiresAt,
  type CustomMcpOAuthMetadata,
  exchangeCustomMcpCode,
  startCustomMcpAuthorization,
  validateOAuthCallbackIssuer,
} from "@/agent/custom-mcp-oauth.ts";
import { probeRemoteMcpEndpoint, type RemoteMcpProbeResult } from "@/agent/mcp-remote-probe.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { CustomAppSignIn } from "@/apps/app-connect-page.ts";
import {
  type ConnectQueue,
  type ConnectStateStore,
  type CustomMcpConnectStep,
  type CustomMcpPendingConnectStep,
  newConnectToken,
} from "@/apps/app-connect-state.ts";
import type { PgPool } from "@/db/pool.ts";
import { encryptTeamSecret } from "@/secrets/team-secrets.ts";
import { createLogger } from "@/shared/logger.ts";
import {
  customMcpOAuthAuthority,
  holdCustomMcpSignInActor,
  loadCustomMcpOAuthActor,
  loadCustomMcpOAuthInstallation,
} from "./custom-mcp-oauth-routes.ts";
import { buildCustomMcpToolManifest } from "./mcp-custom-servers.ts";
import { upsertMcpPermissionDefaults } from "./mcp-installation-ops.ts";

const log = createLogger("custom-mcp-oauth-chain");

/** The registration the chain continues on, with the endpoint the bearer will be sent to. */
interface CurrentRegistrationRow {
  registration_id: string;
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string | null;
  revocation_endpoint: string | null;
  resource: string;
  client_id: string;
  redirect_uri: string;
  endpoint_url: string;
}

/** A step with every value `go` stamped, or null when it never reached the provider. */
type StampedStep = CustomMcpConnectStep &
  Required<
    Pick<
      CustomMcpConnectStep,
      "registrationId" | "clientId" | "tokenEndpoint" | "resource" | "endpointUrl" | "redirectUri" | "issuer"
    >
  >;
function stampedStep(step: CustomMcpConnectStep): StampedStep | null {
  const { registrationId, clientId, tokenEndpoint, resource, endpointUrl, redirectUri, issuer } = step;
  if (!registrationId || !clientId || !tokenEndpoint || !resource || !endpointUrl || !redirectUri || !issuer) {
    return null;
  }
  return { ...step, registrationId, clientId, tokenEndpoint, resource, endpointUrl, redirectUri, issuer };
}

/** The chain page's name for a custom step: display name plus the authorization host. */
export function customMcpStepLabel(pending: CustomMcpPendingConnectStep): string {
  const name = pending.displayName ?? pending.installationId;
  const host = pending.issuer ? new URL(pending.issuer).hostname : null;
  return host ? `${name} (${host})` : name;
}

/** What the chain page says a custom step signs in to: the app, at its own server's host. */
export function customMcpSignInCopy(pending: CustomMcpPendingConnectStep): CustomAppSignIn | undefined {
  if (!pending.issuer) return undefined;
  return { app: pending.displayName ?? pending.installationId, host: new URL(pending.issuer).hostname };
}

/** Test seams for the provider calls; production uses the pinned fetch and the real probe. */
export interface CustomMcpChainNetwork {
  exchange?: typeof exchangeCustomMcpCode;
  probe?: (endpointUrl: string, headers: Record<string, string>) => Promise<RemoteMcpProbeResult>;
  encrypt?: (value: string) => string;
}

/** What the custom step borrows from the chain that hosts it. */
export interface CustomMcpChainHost extends CustomMcpChainNetwork {
  pool: PgPool;
  state: ConnectStateStore;
  /** Ends the chain on the connected page with the queue's done/failed lists. */
  finish(queueId: string, queue: ConnectQueue, req: Request): Promise<Response>;
  /** The chain's refusal: the queue is marked failed and deleted, nothing of it can resume. */
  closeQueue(queueId: string, queue: ConnectQueue, code: string): Promise<void>;
  /** A no-store redirect to the connected page carrying `params`. */
  connectedRedirect(queue: Pick<ConnectQueue, "connectOrigin"> | null, params: string): Response;
  /** A no-store redirect to the provider's authorization page. */
  redirect(location: string): Response;
  /** The same person: their own session, or the handed-off chain's cookie after its code. */
  browserBound(queue: ConnectQueue, queueId: string, req: Request, ctx: AuthContext): boolean;
}

/**
 * The `custom_mcp` step of the app-connect chain: `go` sends the browser to the
 * registered authorization server, the callback exchanges the code, stores the
 * person's own grant and fills the app's tool list. Every refusal closes the
 * queue the way the Composio step does; every provider failure is the chain's
 * ordinary failed outcome.
 */
export function createCustomMcpChainSteps(host: CustomMcpChainHost) {
  const { pool, state } = host;
  const exchange = host.exchange ?? exchangeCustomMcpCode;
  const probe = host.probe ?? probeRemoteMcpEndpoint;
  const encrypt = host.encrypt ?? encryptTeamSecret;

  async function failStep(queueId: string, queue: ConnectQueue, installationId: string, req: Request) {
    if (!queue.failed.includes(installationId)) queue.failed.push(installationId);
    return host.finish(queueId, queue, req);
  }

  async function currentRegistration(installationId: string): Promise<CurrentRegistrationRow | null> {
    const result = await pool.query<CurrentRegistrationRow>(
      `SELECT c.registration_id::text, c.issuer, c.authorization_endpoint, c.token_endpoint, c.registration_endpoint,
              c.revocation_endpoint, c.resource, c.client_id, c.redirect_uri, msv.endpoint_url
         FROM mcp_custom_oauth_clients c
         JOIN mcp_installations mi ON mi.id = c.installation_id
         JOIN mcp_server_versions msv ON msv.id = mi.version_id
        WHERE c.installation_id = $1`,
      [installationId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * The first sign-in fills an empty tool list for everyone; later members' sign-ins
   * leave the team-shared list alone ("Refresh tools" is the explicit update). The
   * stamped registration is share-locked for the write, so an endpoint edit that
   * commits in between cannot receive the old server's tools.
   */
  async function storeManifest(installationId: string, registrationId: string, manifest: unknown[]): Promise<boolean> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const registration = await client.query(
        `SELECT 1 FROM mcp_custom_oauth_clients WHERE registration_id = $1 AND installation_id = $2 FOR SHARE`,
        [registrationId, installationId],
      );
      if (registration.rowCount === 0) {
        await client.query("ROLLBACK");
        return false;
      }
      const version = await client.query<{ version_id: string; tool_manifest: unknown }>(
        `SELECT mi.version_id::text, msv.tool_manifest
           FROM mcp_installations mi JOIN mcp_server_versions msv ON msv.id = mi.version_id
          WHERE mi.id = $1 FOR UPDATE OF msv`,
        [installationId],
      );
      const current = version.rows[0];
      if (!current) throw new Error("custom MCP installation disappeared after sign-in");
      if (Array.isArray(current.tool_manifest) && current.tool_manifest.length > 0) {
        await client.query("COMMIT");
        return true;
      }
      await client.query(`UPDATE mcp_server_versions SET tool_manifest = $2::jsonb WHERE id = $1`, [
        current.version_id,
        JSON.stringify(manifest),
      ]);
      const bindings = await client.query<{ id: string }>(
        `SELECT id::text FROM mcp_bindings WHERE installation_id = $1`,
        [installationId],
      );
      for (const binding of bindings.rows) {
        await client.query(`DELETE FROM mcp_tool_permissions WHERE binding_id = $1`, [binding.id]);
        await upsertMcpPermissionDefaults(client, binding.id, manifest);
      }
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    /** `go` for a custom step: to the provider, on the registration the chain started with. */
    async advance(queueId: string, queue: ConnectQueue, pending: CustomMcpPendingConnectStep, req: Request) {
      // The registration the chain started on is checked first, on every Continue: a repointed
      // app ends the chain even when a link to the old server is still live.
      const row = await currentRegistration(pending.installationId);
      if (!row || row.registration_id !== pending.registrationId) {
        log.warn("custom MCP registration changed before the sign-in started", {
          installationId: pending.installationId,
        });
        return failStep(queueId, queue, pending.installationId, req);
      }
      // A Continue or reload while the consent screen is open goes back to the same
      // link: same state, same PKCE verifier, so the open screen still completes.
      if (pending.redirectUrl && (await state.stepAlive(pending.state))) return host.redirect(pending.redirectUrl);
      if (!checkResourceAllowed({ requestedResource: row.endpoint_url, configuredResource: row.resource })) {
        return failStep(queueId, queue, pending.installationId, req);
      }
      const metadata: CustomMcpOAuthMetadata = {
        issuer: row.issuer,
        authorization_endpoint: row.authorization_endpoint,
        token_endpoint: row.token_endpoint,
        registration_endpoint: row.registration_endpoint ?? row.issuer,
        ...(row.revocation_endpoint ? { revocation_endpoint: row.revocation_endpoint } : {}),
        resource: row.resource,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      };
      // A link that expired is re-issued under a fresh state; the SDK mints a fresh verifier either way.
      const stepState = pending.redirectUrl ? newConnectToken() : pending.state;
      const authorization = await startCustomMcpAuthorization(metadata, row.client_id, row.redirect_uri, stepState);
      const url = authorization.authorizationUrl.toString();
      await state.putStep(stepState, {
        kind: "custom_mcp",
        queueId,
        userId: queue.userId,
        installationId: pending.installationId,
        pkceVerifier: authorization.codeVerifier,
        registrationId: row.registration_id,
        clientId: row.client_id,
        tokenEndpoint: row.token_endpoint,
        resource: row.resource,
        endpointUrl: row.endpoint_url,
        redirectUri: row.redirect_uri,
        issuer: row.issuer,
      });
      queue.pendingStep = {
        ...pending,
        state: stepState,
        pkceVerifier: authorization.codeVerifier,
        clientId: row.client_id,
        tokenEndpoint: row.token_endpoint,
        resource: row.resource,
        endpointUrl: row.endpoint_url,
        redirectUrl: url,
      };
      await state.saveQueue(queueId, queue);
      return host.redirect(url);
    },

    /** The provider sent the browser back with `state` (already consumed by the caller). */
    async callback(step: CustomMcpConnectStep, req: Request, ctx: AuthContext): Promise<Response> {
      const url = new URL(req.url);
      const queue = await state.loadQueue(step.queueId);
      if (!queue || queue.userId !== step.userId) return host.connectedRedirect(null, "reason=expired");
      const refuse = async (code: string): Promise<Response> => {
        log.warn("refused a custom MCP sign-in callback", { code, installationId: step.installationId });
        await host.closeQueue(step.queueId, queue, code);
        return host.connectedRedirect(queue, `failed=${encodeURIComponent(step.installationId)}&reason=mismatch`);
      };
      // Binding comes first: nothing below talks to the provider for a browser that is not the starter's.
      if (!host.browserBound(queue, step.queueId, req, ctx)) return refuse("browser_mismatch");
      if (queue.pendingStep?.kind === "custom_mcp") queue.pendingStep = null;
      const installation = await loadCustomMcpOAuthInstallation(pool, step.installationId);
      if (!installation || !queue.toolkits.includes(step.installationId)) return refuse("unknown_installation");
      const actor = await loadCustomMcpOAuthActor(pool, installation, step.userId);
      if (!actor || (await customMcpOAuthAuthority(pool, installation, actor)) !== "allowed") {
        return refuse("authority_lost");
      }
      const stamped = stampedStep(step);
      if (!stamped || stamped.registrationId !== installation.registration_id) return refuse("registration_mismatch");
      try {
        validateOAuthCallbackIssuer(url.searchParams.get("iss"), stamped.issuer);
      } catch {
        return refuse("issuer_mismatch");
      }
      const code = url.searchParams.get("code");
      if (url.searchParams.get("error") || !code) return failStep(step.queueId, queue, step.installationId, req);

      const metadata: CustomMcpOAuthMetadata = {
        issuer: stamped.issuer,
        authorization_endpoint: stamped.issuer,
        token_endpoint: stamped.tokenEndpoint,
        registration_endpoint: stamped.issuer,
        resource: stamped.resource,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      };
      let tokens: OAuthTokens;
      try {
        tokens = await exchange(metadata, stamped.clientId, stamped.redirectUri, code, stamped.pkceVerifier);
      } catch (error) {
        // The provider refused the code (or the pinned fetch refused the provider): the
        // chain's ordinary failed outcome, never a 500 and never a token row.
        log.warn("custom MCP code exchange failed", {
          installationId: step.installationId,
          error: error instanceof Error ? error.name : "unknown",
        });
        return failStep(step.queueId, queue, step.installationId, req);
      }
      if (!tokens.access_token) return failStep(step.queueId, queue, step.installationId, req);
      // The bearer is tried against the MCP endpoint it will be sent to on every turn, not the
      // (possibly broader) resource indicator; a grant that cannot list tools is not a sign-in.
      // It is tried before anything is written, so a failed sign-in never replaces a working one.
      let manifest: ReturnType<typeof buildCustomMcpToolManifest>;
      try {
        manifest = buildCustomMcpToolManifest(
          await probe(stamped.endpointUrl, { Authorization: `Bearer ${tokens.access_token}` }),
        );
      } catch (error) {
        log.warn("custom MCP sign-in could not list the app's tools", {
          installationId: step.installationId,
          error: error instanceof Error ? error.message : "unknown",
        });
        return failStep(step.queueId, queue, step.installationId, req);
      }
      // Every encryption is unique, so this ciphertext names this callback's own grant below.
      const accessCiphertext = encrypt(tokens.access_token);
      // The exchange and the probe took time: re-check authority and write the grant in one
      // short transaction that holds the person's membership and account. Offboarding deletes
      // the membership first and the person's grants after it, so a removal either finished
      // before this point (refused here) or waits for this commit and then revokes the grant.
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const held = await holdCustomMcpSignInActor(client, step.userId, installation.team_id);
        const actorNow = held ? await loadCustomMcpOAuthActor(client, installation, step.userId) : null;
        if (!actorNow || (await customMcpOAuthAuthority(client, installation, actorNow)) !== "allowed") {
          await client.query("ROLLBACK");
          return refuse("authority_lost");
        }
        await client.query(
          `INSERT INTO mcp_user_oauth_tokens
             (installation_id, user_id, registration_id, access_ciphertext, refresh_ciphertext, access_expires_at, refresh_claimed_at, connected_at)
           VALUES ($1, $2, $3, $4, $5, $6, NULL, now())
           ON CONFLICT (installation_id, user_id) DO UPDATE
             SET registration_id = EXCLUDED.registration_id, access_ciphertext = EXCLUDED.access_ciphertext,
                 refresh_ciphertext = EXCLUDED.refresh_ciphertext, access_expires_at = EXCLUDED.access_expires_at,
                 refresh_claimed_at = NULL, connected_at = now()`,
          [
            step.installationId,
            step.userId,
            stamped.registrationId,
            accessCiphertext,
            tokens.refresh_token ? encrypt(tokens.refresh_token) : null,
            accessExpiresAt(tokens.expires_in),
          ],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        // The FK to the registration version refused the row: the app was repointed mid-chain.
        log.warn("custom MCP registration changed while sign-in was finishing", {
          installationId: step.installationId,
          error: error instanceof Error ? error.message : "unknown",
        });
        return failStep(step.queueId, queue, step.installationId, req);
      } finally {
        client.release();
      }
      let stored = false;
      try {
        stored = await storeManifest(step.installationId, stamped.registrationId, manifest);
      } catch (error) {
        log.warn("custom MCP sign-in could not store the app's tools", {
          installationId: step.installationId,
          error: error instanceof Error ? error.message : "unknown",
        });
      }
      if (!stored) {
        // The registration went away after the write: drop only this callback's grant, so a
        // second sign-in that finished meanwhile keeps its working row.
        await pool.query(
          `DELETE FROM mcp_user_oauth_tokens
            WHERE installation_id = $1 AND user_id = $2 AND registration_id = $3 AND access_ciphertext = $4`,
          [step.installationId, step.userId, stamped.registrationId, accessCiphertext],
        );
        return failStep(step.queueId, queue, step.installationId, req);
      }
      queue.done.push(step.installationId);
      await state.saveQueue(step.queueId, queue);
      return host.finish(step.queueId, queue, req);
    },
  };
}
