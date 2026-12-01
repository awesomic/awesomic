import type { PgPool } from "@/db/pool.ts";
import type { ProxyLlmProvider } from "@/sandbox/proxy/usage-capture.ts";
import { createLogger } from "@/shared/logger.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";

const log = createLogger("turn-spend-meter");

/**
 * What one turn has observably spent, and whether that has reached what it may
 * spend.
 *
 * `checkQuota` only decides whether a turn may START. Once it runs, the payer's
 * remaining balance at that moment is the turn's ceiling, and every provider —
 * not only the one whose SDK takes a budget option — must stop there. Spend is
 * seen from three places:
 *
 * - root provider usage events (Claude, OpenCode, Cursor stream token counts);
 * - what the host broker observed the upstream bill for this turn's inferences
 *   (`sandbox_llm_usage` for Vercel sandboxes, `runtime_llm_usage` for attached
 *   DigitalOcean runtimes), the only mid-turn signal for providers such as
 *   Codex whose CLI reports usage once, at the end;
 * - children and media, which report their own spend.
 *
 * Usage events and broker rows can describe the same inferences: the root and
 * every Fusion child call upstream with the turn's broker token. They are
 * compared per upstream (the broker row's provider), taking the larger of the
 * two observations, so each dollar counts once. Spend the broker cannot see
 * (Cursor, a host-run turn) counts from its events alone.
 */
interface TurnSpendMeter {
  /** Root usage reported by the current provider run, cumulative within that run. */
  recordRootRun(estimatedUsd: number): void;
  /** A resumed dropped run reports from zero; earlier runs still count. */
  beginContinuation(): void;
  addMedia(usd: number): void;
  /** A Fusion child's spend so far, keyed by its occurrence. */
  recordChild(occurrenceId: string, provider: AgentProviderId, usd: number): void;
  /** A child's final usage is saved: the payer's balance as read from the database now includes it. */
  settleChild(occurrenceId: string): void;
  /**
   * Call right BEFORE reading the payer's live Studio balance from the
   * database, for the Studio-funded children of a turn whose root Studio does
   * not bound (a personal subscription); pass the read to the returned
   * function. Children saved before the read began (`settleChild`) are in it;
   * the others still draw on it. A read that began before the one already
   * applied is ignored, so the balance never goes back to a staler read.
   */
  beginChildBalanceRead(): (remainingUsd: number | undefined) => void;
  /**
   * What children may still spend of that balance, or undefined when none was
   * set: unsaved child usage and the turn's broker-observed spend, each dollar once.
   */
  childBalanceRemainingUsd(): number | undefined;
  /** Cumulative broker-observed spend for this turn, per upstream. */
  observeBroker(byUpstream: ReadonlyMap<string, number>): void;
  /**
   * The payer's remaining balance at turn start, already narrowed by any
   * session ceiling. `undefined` when Studio bounds nothing (a personal
   * subscription, or an unlimited team with no per-user cap).
   */
  setCeiling(usd: number | undefined): void;
  /** Whether Studio bounds this turn at all (a balance or session ceiling applies). */
  readonly hasCeiling: boolean;
  /**
   * What a provider that enforces its own budget may still spend in the run
   * about to start: the ceiling less everything the turn has already spent —
   * earlier runs' root and broker spend, children and media.
   */
  providerBudgetUsd(): number | undefined;
  readonly rootUsd: number;
  readonly totalUsd: number;
  /** Interrupts the turn once, the first time spend reaches a bound. */
  requestPauseIfNeeded(): void;
}

/**
 * The broker upstream a provider's inferences go through, or null when no
 * broker row can ever describe them. Exhaustive over the closed provider set.
 */
const BROKER_UPSTREAM_BY_PROVIDER: Readonly<Record<AgentProviderId, ProxyLlmProvider | null>> = {
  claude: "anthropic",
  codex: "openai",
  opencode: "openrouter",
  cursor: null,
};

export function createTurnSpendMeter(input: {
  /** The root agent's provider, which decides which broker rows its usage events overlap. */
  rootProvider: AgentProviderId;
  /** A per-chat ceiling's remaining amount, or null when the chat has none. */
  sessionRemainingUsd: number | null;
  /** True once something else already asked to pause this turn. */
  isPauseRequested: () => boolean;
  onExhausted: () => void;
}): TurnSpendMeter {
  let rootUsd = 0;
  let continuedRunsUsd = 0;
  let mediaUsd = 0;
  let brokerByUpstream: ReadonlyMap<string, number> = new Map();
  let ceilingUsd: number | undefined;
  const children = new Map<string, { provider: AgentProviderId; usd: number }>();
  const settledChildren = new Set<string>();
  let childBalance: { remainingUsd: number; alreadySettled: ReadonlySet<string>; read: number } | undefined;
  let childBalanceReads = 0;

  const totalUsd = (): number => {
    const eventsByUpstream = new Map<string | null, number>();
    const addEvents = (provider: AgentProviderId, usd: number): void => {
      const upstream = BROKER_UPSTREAM_BY_PROVIDER[provider];
      eventsByUpstream.set(upstream, (eventsByUpstream.get(upstream) ?? 0) + usd);
    };
    addEvents(input.rootProvider, rootUsd);
    for (const child of children.values()) addEvents(child.provider, child.usd);
    let total = mediaUsd + (eventsByUpstream.get(null) ?? 0);
    const upstreams = new Set<string>(brokerByUpstream.keys());
    for (const upstream of eventsByUpstream.keys()) if (upstream) upstreams.add(upstream);
    for (const upstream of upstreams) {
      total += Math.max(eventsByUpstream.get(upstream) ?? 0, brokerByUpstream.get(upstream) ?? 0);
    }
    return total;
  };

  return {
    recordRootRun(estimatedUsd) {
      rootUsd = continuedRunsUsd + estimatedUsd;
    },
    beginContinuation() {
      continuedRunsUsd = rootUsd;
    },
    addMedia(usd) {
      mediaUsd += usd;
    },
    recordChild(occurrenceId, provider, usd) {
      children.set(occurrenceId, { provider, usd });
    },
    settleChild(occurrenceId) {
      settledChildren.add(occurrenceId);
    },
    beginChildBalanceRead() {
      childBalanceReads += 1;
      const read = childBalanceReads;
      const alreadySettled: ReadonlySet<string> = new Set(settledChildren);
      return (remainingUsd) => {
        if (childBalance && childBalance.read > read) return;
        childBalance = remainingUsd === undefined ? undefined : { remainingUsd, alreadySettled, read };
      };
    },
    childBalanceRemainingUsd() {
      if (!childBalance) return undefined;
      // Under a root Studio does not bound, every broker row of this turn is a
      // child's: the root runs on the user's own account, not the broker. A
      // child the broker sees before its CLI reports usage (Codex) still draws
      // on the balance. Per upstream, the larger of the children's events and
      // the broker counts once; what was already saved when the balance was
      // read is in it.
      const allByUpstream = new Map<string | null, number>();
      const savedByUpstream = new Map<string | null, number>();
      for (const [occurrenceId, child] of children) {
        const upstream = BROKER_UPSTREAM_BY_PROVIDER[child.provider];
        allByUpstream.set(upstream, (allByUpstream.get(upstream) ?? 0) + child.usd);
        if (childBalance.alreadySettled.has(occurrenceId)) {
          savedByUpstream.set(upstream, (savedByUpstream.get(upstream) ?? 0) + child.usd);
        }
      }
      const upstreams = new Set<string | null>([...allByUpstream.keys(), ...brokerByUpstream.keys()]);
      let unsaved = 0;
      for (const upstream of upstreams) {
        const observed = Math.max(
          allByUpstream.get(upstream) ?? 0,
          upstream === null ? 0 : (brokerByUpstream.get(upstream) ?? 0),
        );
        unsaved += Math.max(0, observed - (savedByUpstream.get(upstream) ?? 0));
      }
      return Math.max(0, childBalance.remainingUsd - unsaved);
    },
    observeBroker(byUpstream) {
      brokerByUpstream = byUpstream;
    },
    setCeiling(usd) {
      ceilingUsd = usd;
    },
    providerBudgetUsd() {
      return ceilingUsd === undefined ? undefined : Math.max(0, ceilingUsd - totalUsd());
    },
    get hasCeiling() {
      return ceilingUsd !== undefined;
    },
    get rootUsd() {
      return rootUsd;
    },
    get totalUsd() {
      return totalUsd();
    },
    requestPauseIfNeeded() {
      if (input.isPauseRequested()) return;
      const bounds = [input.sessionRemainingUsd, ceilingUsd].filter(
        (bound): bound is number => typeof bound === "number",
      );
      if (bounds.length === 0) return;
      if (totalUsd() < Math.min(...bounds)) return;
      input.onExhausted();
    },
  };
}

/**
 * The payer's live balance for a turn's sub-agents, read as each one starts
 * (not the turn-start verdict), so every child draws on the one real balance.
 * Under a Studio-funded root, whatever the turn may still spend bounds them
 * (its own pause stops everything at the ceiling); under a
 * personal-subscription root, the balance less what earlier children have
 * spent but not yet saved.
 */
export function childBalanceReader<Quota extends { remainingUsd?: number | null }>(input: {
  turnSpend: Pick<TurnSpendMeter, "beginChildBalanceRead" | "childBalanceRemainingUsd" | "providerBudgetUsd">;
  studioFunded: boolean;
  readQuota(): Promise<Quota | null>;
}): () => Promise<{ quota: Quota | null; remainingUsd: number | undefined }> {
  return async () => {
    // Begun before the read, so a child saved while it runs is counted exactly once.
    const applyChildBalance = input.studioFunded ? null : input.turnSpend.beginChildBalanceRead();
    const quota = await input.readQuota();
    const quotaRemainingUsd = typeof quota?.remainingUsd === "number" ? quota.remainingUsd : undefined;
    if (!applyChildBalance) {
      const bounds = [quotaRemainingUsd, input.turnSpend.providerBudgetUsd()].filter(
        (bound): bound is number => typeof bound === "number",
      );
      return { quota, remainingUsd: bounds.length > 0 ? Math.min(...bounds) : undefined };
    }
    applyChildBalance(quotaRemainingUsd);
    return { quota, remainingUsd: input.turnSpend.childBalanceRemainingUsd() };
  };
}

/**
 * The broker writes a row the moment each inference response completes; the
 * reconciler only settles rows older than its five-minute grace. Polling well
 * inside that grace sees every row while it is still unreconciled, which is the
 * partial index this read uses.
 */
export const BROKERED_TURN_SPEND_POLL_MS = 5_000;

interface BrokeredAttemptSpend {
  attemptId: string;
  /** The row's upstream as recorded; a value no provider maps to still counts in full. */
  upstream: string;
  costUsd: number;
}

type ReadBrokeredTurnSpend = () => Promise<readonly BrokeredAttemptSpend[]>;

export function createBrokeredTurnSpendReader(
  pool: Pick<PgPool, "query">,
  scope: { sessionId: string; turnId: string },
): ReadBrokeredTurnSpend {
  return async () => {
    // Vercel-sandbox (`sbx_`) rows carry the turn directly; an attached
    // runtime's (`rt_`) rows reach it through the turn-scoped token that
    // authorized the request.
    const { rows } = await pool.query<{ attempt_id: string; provider: string; cost_usd: string | number }>(
      `SELECT 'sbx:' || attempt_id AS attempt_id, provider,
              GREATEST(cost_usd, COALESCE(provider_cost_usd, 0)) AS cost_usd
         FROM sandbox_llm_usage
        WHERE session_id = $1::uuid AND turn_scope = $2::text AND reconciled_at IS NULL
       UNION ALL
       SELECT 'rt:' || u.id::text AS attempt_id, u.provider,
              GREATEST(u.cost_usd, COALESCE(u.provider_cost_usd, 0)) AS cost_usd
         FROM runtime_llm_usage u
         JOIN runtime_tokens t ON t.id = u.token_id
        WHERE u.session_id = $1::uuid AND t.turn_id::text = $2::text AND u.reconciled_at IS NULL`,
      [scope.sessionId, scope.turnId],
    );
    return rows.map((row) => ({
      attemptId: row.attempt_id,
      upstream: row.provider,
      costUsd: Number(row.cost_usd) || 0,
    }));
  };
}

/**
 * Feeds broker-observed spend for one turn into the meter until stopped. Each
 * attempt keeps the largest cost seen for it, so a row the reconciler settles
 * between polls still counts. A failed read keeps the last total and is
 * reported, because a database blip must not end a running turn.
 */
export function watchBrokeredTurnSpend(input: {
  read: ReadBrokeredTurnSpend;
  onObserved: (byUpstream: ReadonlyMap<string, number>) => void;
  onError: (error: unknown) => void;
}): { stop(): Promise<void> } {
  const attempts = new Map<string, { upstream: string; costUsd: number }>();
  let stopped = false;
  let inFlight: Promise<void> = Promise.resolve();
  const poll = async (): Promise<void> => {
    try {
      for (const attempt of await input.read()) {
        const seenUsd = attempts.get(attempt.attemptId)?.costUsd ?? 0;
        attempts.set(attempt.attemptId, { upstream: attempt.upstream, costUsd: Math.max(seenUsd, attempt.costUsd) });
      }
    } catch (error) {
      input.onError(error);
      return;
    }
    if (stopped) return;
    const byUpstream = new Map<string, number>();
    for (const { upstream, costUsd } of attempts.values()) {
      byUpstream.set(upstream, (byUpstream.get(upstream) ?? 0) + costUsd);
    }
    input.onObserved(byUpstream);
  };
  const tick = (): void => {
    inFlight = inFlight.then(poll);
  };
  tick();
  const timer = setInterval(tick, BROKERED_TURN_SPEND_POLL_MS);
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    },
  };
}

/**
 * Drives the meter from broker-recorded spend while a turn with a balance
 * ceiling runs, or while its Studio-funded children may draw on the payer's
 * balance under a root Studio does not bound (`boundsChildren`). Without
 * either (or a database) there is nothing to bound. `requestPauseIfNeeded`
 * runs after every observation: the turn's pause and the children's stop.
 */
export function watchTurnBrokeredSpend(
  pool: Pick<PgPool, "query"> | undefined,
  meter: TurnSpendMeter,
  scope: { sessionId: string; turnId: string },
  bounds: { boundsChildren: boolean; requestPauseIfNeeded(): void },
): { stop(): Promise<void> } | null {
  if (!pool || (!meter.hasCeiling && !bounds.boundsChildren)) return null;
  return watchBrokeredTurnSpend({
    read: createBrokeredTurnSpendReader(pool, scope),
    onObserved: (byUpstream) => {
      meter.observeBroker(byUpstream);
      bounds.requestPauseIfNeeded();
    },
    onError: (error) =>
      log.warn("brokered turn spend read failed", { session_id: scope.sessionId, error: String(error) }),
  });
}
