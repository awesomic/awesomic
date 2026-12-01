/**
 * Two real turns of one chat through the provider-auth runtime and the real
 * Codex account lock, with the worker dying between them: the first turn never
 * finalizes, so its lock and its recorded credential copy stay behind.
 */
import { describe, expect, test } from "bun:test";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import { createCodexAccountLock } from "../codex-account-lock.ts";
import { createProviderAuthRuntime } from "../runtime.ts";

const ACCOUNT_ID = "10000000-0000-4000-8000-000000000001";
const ACTOR_ID = "20000000-0000-4000-8000-000000000002";
const AUTH_EPOCH = "30000000-0000-4000-8000-000000000003";
const SESSION_ID = "40000000-0000-4000-8000-000000000004";
const OTHER_SESSION_ID = "40000000-0000-4000-8000-000000000009";
const TASK_ID = "70000000-0000-4000-8000-000000000007";
const DROPLET = "80000000-0000-4000-8000-000000000008";
const AUTH_JSON = {
  auth_mode: "chatgpt" as const,
  OPENAI_API_KEY: null,
  tokens: {
    id_token: "header.payload.signature",
    access_token: "access-token-long-enough",
    refresh_token: "refresh-token-long-enough",
    account_id: "provider-account",
  },
  last_refresh: "2026-10-22T12:00:00Z",
};

const DRAINED = Object.freeze({ state: "empty" as const });

class FakeRedis {
  value: string | null = null;
  async get() {
    return this.value;
  }
  async set(_key: string, value: string, _px: "PX", _ttl: number, _nx: "NX") {
    if (this.value !== null) return null;
    this.value = value;
    return "OK";
  }
  async eval(_script: string, _keys: number, _key: string, expected: string, replacement?: string) {
    if (this.value !== expected) return 0;
    this.value = replacement ?? null;
    return 1;
  }
}

type Turn = { runtimeKind: RuntimeBackendKind; sandboxName: string | null; serverId: string | null };

/** Redis, the selections table, the droplets and every Codex process that received the token. */
function world() {
  const redis = new FakeRedis();
  const copies: Array<{ sessionId: string; turn: Turn }> = [];
  const deletedServers = new Set<string>();
  const liveWorkers = new Set<string>();
  const credentialWrites: Turn[] = [];
  const events: string[] = [];

  function worker(workerId: string, options: { prepareFails?: boolean } = {}) {
    liveWorkers.add(workerId);
    const lock = createCodexAccountLock(redis as never, {
      workerId,
      isWorkerAlive: async (id) => liveWorkers.has(id),
      listCredentialCopies: async ({ sessionId }) =>
        copies
          .filter((copy) => copy.sessionId === sessionId)
          .map(({ turn }) => ({
            runtimeKind: turn.runtimeKind,
            sandboxName: turn.sandboxName,
            expired: false,
            serverDeleted: turn.serverId !== null && deletedServers.has(turn.serverId),
          })),
    });
    const selection: ProviderAuthSelectionRow = {
      id: crypto.randomUUID(),
      agent_session_id: SESSION_ID,
      message_id: crypto.randomUUID(),
      provider: "codex",
      auth_source: "user_subscription",
      selection_reason: null,
      actor_user_id_snapshot: ACTOR_ID,
      account_id_snapshot: ACCOUNT_ID,
      account_label_snapshot: "Work",
      auth_epoch_snapshot: AUTH_EPOCH,
      funding_source: "personal_subscription",
      created_at: "2026-10-22T12:00:00Z",
    };
    let current: Turn | null = null;
    let currentSession = SESSION_ID;
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        resolve: async () => ({ selection, resetProviderContinuity: false }),
        isPersonalSelectionStillEligible: async () => true,
      } as never,
      codexLock: lock,
      runtimeStore: {
        prepareCustomProxyCredential: async () => {
          throw new Error("not a proxy turn");
        },
        prepareMaterializationCredential: async ({ generation, runtimeKind, runtimeServerId, sandboxName }) => {
          if (options.prepareFails) throw new Error("database unavailable");
          copies.push({ sessionId: currentSession, turn: { runtimeKind, sandboxName, serverId: runtimeServerId } });
          return {
            selectionId: selection.id,
            accountId: ACCOUNT_ID,
            actorUserId: ACTOR_ID,
            provider: "codex" as const,
            authEpoch: AUTH_EPOCH,
            credentialVersion: "1",
            materializationGeneration: generation,
            credential: { bundle_version: 1 as const, provider: "codex" as const, auth_json: AUTH_JSON },
          };
        },
        persistCodexRefresh: async () => "updated" as const,
        releaseMaterialization: async () => undefined,
        recordFailure: async () => true,
        recordSuccess: async () => undefined,
      },
      materializer: {
        materialize: async () => {
          credentialWrites.push(current as Turn);
          events.push(`credentials written on ${current?.runtimeKind}`);
          return {
            authHome: "/private/auth",
            adapterInput: {
              source: "user_subscription" as const,
              provider: "codex" as const,
              providerEnv: { CODEX_HOME: "/private/auth" },
              redactionValues: [],
            },
            readCodexRefresh: async () => AUTH_JSON,
            release: async () => undefined,
            releaseAfterProcessGenerationEmpty: async () => undefined,
          };
        },
      } as never,
    });
    return {
      /** Runs a turn up to a live Codex process; the caller decides whether the worker then dies. */
      startTurn(turn: Turn) {
        return this.startTurnAs(SESSION_ID, turn);
      },
      startTurnAs(sessionId: string, turn: Turn) {
        current = turn;
        currentSession = sessionId;
        const sandbox =
          turn.runtimeKind === "vercel"
            ? {
                createProviderProcessGeneration: async () => {
                  events.push("leftover generations killed");
                  return {
                    runCommandDetached: async () => undefined,
                    drain: async () => DRAINED,
                    accepts: (receipt: unknown) => receipt === DRAINED,
                  };
                },
              }
            : turn.runtimeKind === "digitalocean"
              ? {}
              : null;
        return runtime.materialize({
          selection,
          model: "gpt-5.3-codex",
          taskId: TASK_ID,
          sessionId,
          runtimeKind: turn.runtimeKind,
          warmLeaseOwned: true,
          cwd: "/runtime/task",
          sandbox: sandbox as never,
          abortController: new AbortController(),
          exclusiveRuntimeLease: true,
          runtimeServerId: turn.serverId,
          sandboxName: turn.sandboxName,
        });
      },
      /** A turn that ends normally: its generation drained, its leases released. */
      finish(active: Awaited<ReturnType<typeof runtime.materialize>>) {
        return runtime.finalize(active, { successful: true, processCompletionReceipt: DRAINED });
      },
      /** SIGKILL / OOM / deploy: no finalize, no release. */
      die() {
        liveWorkers.delete(workerId);
      },
    };
  }

  return { worker, credentialWrites, events, deletedServers };
}

const onDroplet: Turn = { runtimeKind: "digitalocean", sandboxName: null, serverId: DROPLET };
const onVercel = (sandboxName = "chat-vm"): Turn => ({ runtimeKind: "vercel", sandboxName, serverId: null });

describe("a chat's next Codex turn after its worker died mid-turn", () => {
  test("on Vercel it runs at once, and the leftover Codex is killed before the new credentials land", async () => {
    const w = world();
    const crashed = w.worker("worker-a");
    await crashed.startTurn(onVercel());
    crashed.die();
    w.events.length = 0;

    await w.worker("worker-b").startTurn(onVercel());
    expect(w.events).toEqual(["leftover generations killed", "credentials written on vercel"]);
  });

  test("on Vercel a recovered turn that ends normally frees the account for the person's other chats", async () => {
    const w = world();
    const crashed = w.worker("worker-a");
    await crashed.startTurn(onVercel());
    crashed.die();

    const next = w.worker("worker-b");
    await next.finish(await next.startTurn(onVercel()));
    await w.worker("worker-c").startTurnAs(OTHER_SESSION_ID, onVercel("other-vm"));
    expect(w.credentialWrites).toEqual([onVercel(), onVercel(), onVercel("other-vm")]);
  });

  test("on Vercel a next turn that fails before the kill leaves other chats locked out", async () => {
    const w = world();
    const crashed = w.worker("worker-a");
    await crashed.startTurn(onVercel());
    crashed.die();

    await expect(w.worker("worker-b", { prepareFails: true }).startTurn(onVercel())).rejects.toMatchObject({
      code: "materialize_failed",
    });
    const otherChat = w.worker("worker-c");
    await expect(otherChat.startTurnAs(OTHER_SESSION_ID, onVercel())).rejects.toMatchObject({ code: "account_in_use" });
    expect(w.credentialWrites).toEqual([onVercel()]);

    w.events.length = 0;
    await w.worker("worker-d").startTurn(onVercel());
    expect(w.events).toEqual(["leftover generations killed", "credentials written on vercel"]);
  });

  test("on DigitalOcean no second Codex gets the token while the droplet's orphan may still run", async () => {
    const w = world();
    const crashed = w.worker("worker-a");
    await crashed.startTurn(onDroplet);
    crashed.die();

    const next = w.worker("worker-b");
    await expect(next.startTurn(onDroplet)).rejects.toMatchObject({ code: "account_in_use" });
    await expect(next.startTurn(onVercel())).rejects.toMatchObject({ code: "account_in_use" });
    expect(w.credentialWrites).toEqual([onDroplet]);

    // The provisioning reaper deletes the stranded droplet and proves it absent.
    w.deletedServers.add(DROPLET);
    await next.startTurn(onVercel());
    expect(w.credentialWrites).toEqual([onDroplet, onVercel()]);
  });

  test("across runtimes, a Vercel copy nobody can kill blocks a DigitalOcean turn", async () => {
    const w = world();
    const crashed = w.worker("worker-a");
    await crashed.startTurn(onVercel());
    crashed.die();

    const next = w.worker("worker-b");
    await expect(next.startTurn(onDroplet)).rejects.toMatchObject({ code: "account_in_use" });
    await expect(next.startTurn(onVercel("replacement-vm"))).rejects.toMatchObject({ code: "account_in_use" });
    expect(w.credentialWrites).toEqual([onVercel()]);
    await next.startTurn(onVercel());
    expect(w.credentialWrites).toEqual([onVercel(), onVercel()]);
  });

  test("on the host it runs at once: the leftover died with the worker", async () => {
    const w = world();
    const host: Turn = { runtimeKind: "host", sandboxName: null, serverId: null };
    const crashed = w.worker("worker-a");
    await crashed.startTurn(host);
    crashed.die();
    await w.worker("worker-b").startTurn(host);
    expect(w.credentialWrites).toEqual([host, host]);
  });

  test("while the first worker is alive its turn keeps the account", async () => {
    const w = world();
    await w.worker("worker-a").startTurn(onVercel());
    await expect(w.worker("worker-b").startTurn(onVercel())).rejects.toMatchObject({ code: "account_in_use" });
    expect(w.credentialWrites).toEqual([onVercel()]);
  });
});
