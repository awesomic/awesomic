import { loadPersistedRootAuthor } from "@/agent/provider-auth/selection.ts";
import type { PgPool } from "@/db/pool.ts";
import { type KeychainTurnRow, listKeychainEntriesForTurn } from "@/keychain/repository.ts";
import { type KeychainScopeType, resolveEffectiveEntries } from "@/keychain/resolve.ts";
import { viewerScopeSql } from "@/projects/viewer-scope.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import { projectIdFromProjectVmName, projectVmName } from "@/sandbox/project-vm-name.ts";
import { decryptKeychainValue } from "@/secrets/keychain.ts";
import { isKeychainSettingName } from "@/shared/keychain-name.ts";
import {
  isHeaderSafeValue,
  runtimeOwnedHostsFromEnv,
  SEALED_AUTHORIZATION_HEADER,
  validateSealedHeader,
  validateSealedHost,
} from "@/shared/keychain-sealed.ts";
import type { Logger } from "@/shared/logger.ts";
import { isValidUUID } from "@/shared/validation.ts";
import { sandboxEgressAllowDomains } from "./sandbox-turn-policy.ts";

/**
 * The keychain of one agent turn, resolved once by the worker: which saved keys
 * the turn may use (Project > User > Team), the environment that carries the
 * readable ones, the firewall rules that would carry the sealed ones, every
 * value the turn's mask must hide, and the paragraph that tells the agent.
 */

/** What the agent placeholder of a sealed key reads; the firewall adds the real value outside the VM. */
export const SEALED_KEYCHAIN_PLACEHOLDER = "sealed";

export type TurnKeychainDelivery =
  | "readable"
  | "sealed"
  | "sealed_unavailable"
  | "shadowed_by_engine"
  /** A stored name the policy no longer admits for its scope; never delivered. */
  | "name_not_allowed";

export interface TurnKeychainName {
  name: string;
  /** Null for a name the engine shadows: the stored row is not used, so its scope is not shown. */
  scope: KeychainScopeType | null;
  delivery: TurnKeychainDelivery;
  /** The sealed key's host. */
  host?: string;
}

/**
 * One firewall header rule for a sealed key: requests to exactly `host` carry
 * `headerName: headerValue`. Plaintext — never log, store or serialize it.
 */
export interface SealedKeychainRule {
  host: string;
  /** Lowercased header name. */
  headerName: string;
  /** The full header value: `Bearer <value>` for the authorization preset, the raw value otherwise. */
  headerValue: string;
}

export interface TurnKeychain {
  /** Laid under the runtime's own env by every adapter (`withKeychainUnderlay`). */
  env: Record<string, string>;
  names: TurnKeychainName[];
  /** Only when this turn runs on its project's own VM with public egress. Applying them is not this module's job. */
  sealedRules: SealedKeychainRule[];
  /** Every readable and sealed value, for the turn's secret mask (errors, logs, Sentry). */
  maskValues: string[];
  /** `maskValues` without plain settings (`isKeychainSettingName`): what chat-visible output masks. */
  chatMaskValues: string[];
  /** The agent's keychain paragraph; null when the turn has no project or the keychain could not be read. */
  prompt: string | null;
}

export interface ResolveTurnKeychainInput {
  taskId: string;
  sessionId: string;
  messageId: string;
  projectId: string | null;
  /** False for scheduled runs and internal continuations: nobody's personal keys apply. */
  personalEligible: boolean;
  /** The turn's runtime: its sandbox name, and whether its egress is the public (unrestricted) policy. */
  sandbox: { name: string | null; publicEgress: boolean };
}

/** The runtime facts sealed delivery needs: the turn's sandbox name and whether egress is the public policy. */
export function keychainTurnSandbox(
  backend: RuntimeBackendKind,
  sandboxName: string | null | undefined,
): ResolveTurnKeychainInput["sandbox"] {
  return { name: sandboxName ?? null, publicEgress: backend === "vercel" && sandboxEgressAllowDomains().length === 0 };
}

const SCOPE_RANK: Record<KeychainScopeType, number> = { project: 0, user: 1, team: 2 };
const SCOPE_LABEL: Record<KeychainScopeType, string> = { project: "project", user: "personal", team: "team" };

/** A turn with no keychain still carries a mask: the worker adds per-turn custom MCP header values to it. */
export function emptyKeychain(): TurnKeychain {
  return keepValuesOutOfJson({ env: {}, names: [], sealedRules: [], maskValues: [], chatMaskValues: [], prompt: null });
}

/** A secret the turn learned outside the keychain (custom MCP header values): masked everywhere, chat included. */
export function addTurnSecrets(keychain: TurnKeychain, values: readonly string[]): void {
  keychain.maskValues.push(...values);
  keychain.chatMaskValues.push(...values);
}

/**
 * Anything that serializes the result by accident sees names only. On the
 * prototype, not an own property, so a spread never copies it and Bun's
 * `JSON.stringify` honors it.
 */
const NAMES_ONLY_JSON = {
  toJSON(this: TurnKeychain) {
    return { names: this.names };
  },
};

function keepValuesOutOfJson(keychain: TurnKeychain): TurnKeychain {
  return Object.setPrototypeOf(keychain, NAMES_ONLY_JSON);
}

/**
 * Which rows apply: the project's; the project team's unless a guest (a person
 * outside the project's team) sent the turn, the sender is in a team group that
 * sees only their own work, or the project's creator is (one VM per project
 * shares one sealed set, so the creator's rule also covers turns with no sender
 * and the VM's sealed rules); the sender's own keys only when a person sent it
 * and belongs to the project's team.
 */
async function loadTurnRows(
  pool: PgPool,
  input: ResolveTurnKeychainInput & { projectId: string },
): Promise<{ teamId: string; userId: string | null; rows: KeychainTurnRow[] } | null> {
  const author = input.personalEligible
    ? await loadPersistedRootAuthor(pool, {
        messageId: input.messageId,
        sessionId: input.sessionId,
        taskId: input.taskId,
      })
    : null;
  const project = await pool.query<{
    team_id: string;
    author_is_member: boolean;
    author_sees_own: boolean;
    creator_sees_own: boolean;
  }>(
    `SELECT p.team_id::text AS team_id,
            ($2::uuid IS NOT NULL AND EXISTS (
               SELECT 1 FROM memberships m WHERE m.user_id = $2::uuid AND m.team_id = p.team_id)) AS author_is_member,
            -- A turn with no person behind it (a scheduled run, a continuation) is judged as its chat's creator.
            (COALESCE($2::uuid, (SELECT turn_task.created_by FROM tasks turn_task WHERE turn_task.id = $3::uuid)) IS NOT NULL
               AND ${viewerScopeSql("p.team_id", "COALESCE($2::uuid, (SELECT turn_task.created_by FROM tasks turn_task WHERE turn_task.id = $3::uuid))")} = 'own') AS author_sees_own,
            (p.created_by IS NOT NULL AND ${viewerScopeSql("p.team_id", "p.created_by")} = 'own') AS creator_sees_own
       FROM projects p
      WHERE p.id = $1`,
    // The VM-wide sealed read names a pseudo task (`project:<id>`), which has no creator.
    [input.projectId, author?.userId ?? null, isValidUUID(input.taskId) ? input.taskId : null],
  );
  const teamId = project.rows[0]?.team_id;
  if (!teamId) return null;
  const guest = author !== null && project.rows[0]?.author_is_member !== true;
  const userId = author && !guest ? author.userId : null;
  const rows = await listKeychainEntriesForTurn(pool, { projectId: input.projectId, teamId, userId });
  const withoutTeamKeys =
    guest || project.rows[0]?.author_sees_own === true || project.rows[0]?.creator_sees_own === true;
  return { teamId, userId, rows: withoutTeamKeys ? rows.filter((row) => row.scope_type !== "team") : rows };
}

export async function resolveTurnKeychain(
  pool: PgPool,
  input: ResolveTurnKeychainInput,
  log: Pick<Logger, "warn">,
): Promise<TurnKeychain> {
  if (!input.projectId) return emptyKeychain();
  try {
    return await buildTurnKeychain(pool, { ...input, projectId: input.projectId }, log);
  } catch (error) {
    // Non-essential turn setup: the turn runs without keychain keys.
    log.warn("keychain unavailable; turn continues without keychain keys", {
      task_id: input.taskId,
      error: error instanceof Error ? `${error.name}: ${error.message}` : "unknown error",
    });
    return emptyKeychain();
  }
}

/**
 * The sealed rules of a project's VM: project and team keys, nobody's personal
 * ones. Every chat on the VM pushes this same set, so who sent a turn never
 * strips another chat's headers. The caller has checked the VM's egress is public.
 */
export async function resolveProjectSealedRules(pool: PgPool, projectId: string, log: Pick<Logger, "warn">) {
  const ids = { taskId: `project:${projectId}`, sessionId: "", messageId: "", projectId, personalEligible: false };
  const sandbox = { name: projectVmName(projectId), publicEgress: true };
  return (await resolveTurnKeychain(pool, { ...ids, sandbox }, log)).sealedRules;
}

async function buildTurnKeychain(
  pool: PgPool,
  input: ResolveTurnKeychainInput & { projectId: string },
  log: Pick<Logger, "warn">,
): Promise<TurnKeychain> {
  const { projectId } = input;
  const loaded = await loadTurnRows(pool, input);
  if (!loaded) return emptyKeychain();

  const resolved = resolveEffectiveEntries(loaded.rows, { projectId, userId: loaded.userId, teamId: loaded.teamId });
  const sealedRuntime =
    input.sandbox.publicEgress &&
    input.sandbox.name !== null &&
    projectIdFromProjectVmName(input.sandbox.name) === projectId;
  const runtimeHosts = runtimeOwnedHostsFromEnv(process.env);
  const keychain: TurnKeychain = {
    env: {},
    names: [],
    sealedRules: [],
    maskValues: [],
    chatMaskValues: [],
    prompt: null,
  };
  const ruleKeys = new Set<string>();

  // Project rows first, so a project key wins a host+header a team key also signs.
  const ordered = [...resolved.effective].sort(
    (a, b) => SCOPE_RANK[a.entry.scope_type] - SCOPE_RANK[b.entry.scope_type],
  );
  for (const { name, entry } of ordered) {
    let value: string;
    try {
      value = decryptKeychainValue(
        { id: entry.id, scopeType: entry.scope_type, scopeId: entry.scope_id, name: entry.name },
        entry.ciphertext,
      );
    } catch {
      log.warn("keychain entry could not be decrypted; skipped", { task_id: input.taskId, entry_id: entry.id });
      continue;
    }
    keychain.maskValues.push(value);
    if (entry.sealed || !isKeychainSettingName(name)) keychain.chatMaskValues.push(value);
    const scope = entry.scope_type;
    if (!entry.sealed) {
      keychain.env[name] = value;
      keychain.names.push({ name, scope, delivery: "readable" });
      continue;
    }
    const host = validateSealedHost(entry.sealed_host, runtimeHosts);
    const header = validateSealedHeader(entry.sealed_header);
    const ruleKey = host.ok && header.ok ? `${host.host}\n${header.header}` : null;
    if (!sealedRuntime || !host.ok || !header.ok || !isHeaderSafeValue(value) || !ruleKey || ruleKeys.has(ruleKey)) {
      keychain.names.push({ name, scope, delivery: "sealed_unavailable" });
      continue;
    }
    ruleKeys.add(ruleKey);
    keychain.sealedRules.push({
      host: host.host,
      headerName: header.header,
      headerValue: header.header === SEALED_AUTHORIZATION_HEADER ? `Bearer ${value}` : value,
    });
    keychain.env[name] = SEALED_KEYCHAIN_PLACEHOLDER;
    keychain.names.push({ name, scope, delivery: "sealed", host: host.host });
  }
  for (const { name, reason } of resolved.dropped) {
    const delivery = reason === "engine_reserved_name" ? "shadowed_by_engine" : "name_not_allowed";
    keychain.names.push({ name, scope: null, delivery });
  }
  keychain.names.sort((a, b) => a.name.localeCompare(b.name));
  keychain.prompt = formatKeychainPrompt(projectId, keychain.names);
  return keepValuesOutOfJson(keychain);
}

function describeName(entry: TurnKeychainName): string {
  const scope = entry.scope ? SCOPE_LABEL[entry.scope] : "";
  switch (entry.delivery) {
    case "readable":
      return `${entry.name} (${scope})`;
    case "sealed":
      return `${entry.name} (${scope}, sealed for ${entry.host} — call that host normally without adding auth)`;
    case "sealed_unavailable":
      return `${entry.name} (sealed, unavailable on this runtime)`;
    case "shadowed_by_engine":
      return `${entry.name} (not available: shadowed by the engine — ask the user to rename it)`;
    case "name_not_allowed":
      return `${entry.name} (not available: this name is not allowed — ask the user to rename it)`;
  }
}

/** The agent's keychain paragraph. Names only: a value never enters a prompt. */
export function formatKeychainPrompt(projectId: string, names: readonly TurnKeychainName[]): string {
  const list = names.length > 0 ? names.map(describeName).join(", ") : "none";
  return [
    `Keychain for this turn: ${list}.`,
    "Use `$NAME`; never print a value; for logins, sign in with a script that reads `$NAME_PASSWORD` rather than typing it into a tool call.",
    "Keys are available to commands you run; the App preview process does not get them yet.",
    `When a key you need is missing, your reply MUST name it exactly and MUST include this exact link with NAME replaced by that name: \`/projects/${projectId}/settings?tab=keychain&add=NAME\` (for a missing FIGMA_TOKEN: \`/projects/${projectId}/settings?tab=keychain&add=FIGMA_TOKEN\`).`,
  ].join(" ");
}
