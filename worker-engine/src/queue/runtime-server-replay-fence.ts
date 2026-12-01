import type { PgPool } from "@/db/pool.ts";
import type { ProviderAuthSource } from "@/integrations/provider-subscription-contract.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { SandboxProviderReplayRefusedError } from "./sandbox-turn-checkout.ts";
import {
  recordWorkerProviderRun,
  retractWorkerProviderRun,
  sandboxProviderCheckoutGeneration,
} from "./sandbox-turn-provider-admission.ts";

/**
 * The runtimes whose broker never latches a turn's provider admission, so the
 * worker records it instead. Named rather than "everything but Vercel" so a new
 * runtime kind has to decide which fence it gets instead of inheriting this one.
 *
 * On Vercel Sandbox the broker records the admission before it forwards the
 * turn's first model request, and the acquire step refuses a redelivery that
 * finds it. A person's own DigitalOcean server and the dev-only host runtime
 * have no such latch — their `rt_` broker tokens skip admission by design — so
 * a worker that died mid-turn had the turn run a second time: the reply twice,
 * the file writes twice, the charge twice (issue #3211).
 */
const WORKER_LATCHED_RUNTIMES: readonly RuntimeBackendKind[] = ["digitalocean", RUNTIME_PROVIDER_CLOUD_RUNNER, "host"];

/**
 * The auth sources whose Vercel Sandbox model traffic crosses Studio's broker,
 * so the broker latches the admission. A personal subscription talks to
 * Anthropic or OpenAI directly and a custom proxy talks to the person's own
 * endpoint: neither reaches the broker, so the worker records their run
 * (issues #3062, #3211). Named, so a new source is recorded by the worker until
 * its traffic is shown to cross the broker. No selection (`null`) means the
 * turn is Studio-funded.
 */
const BROKER_LATCHED_AUTH_SOURCES: readonly ProviderAuthSource[] = ["studio"];

interface TurnIdentity {
  sessionId: string;
  turnId: string;
}

export interface RuntimeServerReplayFence {
  /**
   * Seeds the turn's admission row and throws `SandboxProviderReplayRefusedError`
   * once its provider already ran — the same refusal, and the same terminal
   * disposition, as a Vercel redelivery.
   */
  refuseReplay(turn: TurnIdentity): Promise<void>;
  /**
   * Records, before the provider is launched, that this turn's provider runs.
   * Fails closed: a run that could not be recorded is never launched.
   */
  recordProviderRun(turn: TurnIdentity): Promise<void>;
  /**
   * Gives the record back once the durable retry has admitted another delivery
   * (any retry class: the retry evidence — no provider event, usage or
   * transcript side effect — not this record, proves the provider never reached
   * the model), so the retry is not refused as a replay. A no-op when nothing was
   * launched; throws when the record is not the worker's own to give back, which
   * denies the retry instead of running the provider again.
   */
  retractProviderRun(turn: TurnIdentity): Promise<void>;
}

export function usesWorkerLatchedProviderAdmission(runtime: RuntimeBackendKind): boolean {
  return WORKER_LATCHED_RUNTIMES.includes(runtime);
}

/**
 * Whether the worker, not the broker, records that this turn's provider ran.
 * Both readers of that record — the redelivery refusal and the stale-sandbox
 * retirement proof — see only what the broker carried unless the worker writes it.
 */
export function workerRecordsProviderRun(runtime: RuntimeBackendKind, authSource: ProviderAuthSource | null): boolean {
  if (usesWorkerLatchedProviderAdmission(runtime)) return true;
  return authSource !== null && !BROKER_LATCHED_AUTH_SOURCES.includes(authSource);
}

/**
 * Opens the worker's provider-run fence for one turn, before its runtime is
 * acquired; null where the broker records the run. A worker-latched runtime also
 * refuses here a redelivery whose provider already ran. Vercel's acquire step
 * refuses that from the same row, so a Vercel turn does not read it twice.
 */
export async function openWorkerProviderRunFence(input: {
  runtime: RuntimeBackendKind;
  authSource: ProviderAuthSource | null;
  fence: RuntimeServerReplayFence | undefined;
  pool: PgPool | undefined;
  turn: TurnIdentity;
}): Promise<RuntimeServerReplayFence | null> {
  if (!workerRecordsProviderRun(input.runtime, input.authSource)) return null;
  const fence = input.fence ?? (input.pool ? createRuntimeServerReplayFence(input.pool) : null);
  if (!fence) throw new Error("Durable provider admission pool is unavailable");
  if (usesWorkerLatchedProviderAdmission(input.runtime)) await fence.refuseReplay(input.turn);
  return fence;
}

/**
 * What this delivery's launches left in the ledger, per turn. No entry: nothing
 * was launched, so there is nothing to give back. `owned`: one launch, and this
 * worker wrote the latch. `kept`: the latch is not this worker's to give back —
 * another writer (a broker request of this turn) latched it first, or a second
 * launch in this delivery proves an earlier one ran.
 */
type LaunchRecord = { state: "owned"; owner: string } | { state: "kept" };

/** Why the ledger refused the worker's record; the loop wraps it in `ProviderRunRecordError`. */
const PROVIDER_RUN_RECORD_REFUSALS = {
  turn_row_missing: "the turn's admission row is missing",
  recovery_generation_owns_row: "a recovery generation owns this turn's row",
  turn_row_unlatched: "the turn's row changed while it was being recorded",
} as const;

/** One fence per delivery: `openWorkerProviderRunFence` creates it for the turn it opens. */
export function createRuntimeServerReplayFence(pool: PgPool): RuntimeServerReplayFence {
  const launches = new Map<string, LaunchRecord>();
  const key = (turn: TurnIdentity) => `${turn.sessionId}:${turn.turnId}`;
  return {
    async refuseReplay(turn) {
      if ((await sandboxProviderCheckoutGeneration(pool, turn)) === "provider_admitted") {
        throw new SandboxProviderReplayRefusedError();
      }
    },
    async recordProviderRun(turn) {
      // Generation 0 with no recovery owner. Only a Studio-funded Vercel turn
      // claims a replacement sandbox generation (sandbox-stream-recovery.ts never
      // replays a personal source), and once subscription accounts are on a
      // turn's auth selection is persisted per message, so a worker-recorded
      // turn holds no recovery claim. A turn that still does (the accounts flag
      // switched on between a claimed Studio delivery and its redelivery) fails
      // closed here rather than run unrecorded.
      const record = await recordWorkerProviderRun(pool, turn);
      if (!record.recorded) throw new Error(PROVIDER_RUN_RECORD_REFUSALS[record.refusal]);
      // A second launch in one delivery (a provider continuation, a stale-session
      // retry) means an earlier launch ran, so the latch is kept for good.
      launches.set(
        key(turn),
        !launches.has(key(turn)) && record.owner ? { state: "owned", owner: record.owner } : { state: "kept" },
      );
    },
    async retractProviderRun(turn) {
      const launch = launches.get(key(turn));
      // Nothing launched in this delivery: the failure came before the record.
      if (!launch) return;
      if (launch.state === "kept" || !(await retractWorkerProviderRun(pool, { ...turn, owner: launch.owner }))) {
        throw new Error("This turn's provider record is not the worker's own to give back");
      }
      launches.delete(key(turn));
    },
  };
}
