import type { InstantReadPersistSlot } from "@/agent/instant-read.ts";
import { AGENT_BOOT_NOTE_KIND_INSTANT_READ, type AgentEventEnvelope } from "@/shared/types/events.ts";

/**
 * Instant Read runs beside a new chat's first turn instead of in front of it.
 *
 * It persists like any transcript row, while the turn's own rows take their
 * sequence numbers from the store. So the note and the turn agree on its slot
 * once, when the provider prompt is composed (`settleForProviderPrompt`):
 * - already persisted: its text goes into the prompt, as when it was awaited;
 * - still persisting: that insert finishes first;
 * - still generating: its slot is the next sequence number, which the turn
 *   then skips (`seqFloor`), so the note still shows above the agent's reply
 *   whenever it lands, and the prompt tells the agent one was shown;
 * - the turn ends before a prompt (`abandon`): it is never persisted.
 */
export interface InstantReadTurn {
  /** Passed to the Instant Read runner; it awaits this right before its insert. */
  persistSlot(): Promise<InstantReadPersistSlot>;
  settleForProviderPrompt(latestSeq: () => Promise<number>): Promise<InstantReadPromptState>;
  abandon(): Promise<void>;
  /**
   * Runs one of the worker's own sequence-allocating writes (a lifecycle row
   * read from `latestSeq() + 1`) never at the same time as the note's insert,
   * so neither takes the other's number and is dropped by ON CONFLICT DO
   * NOTHING. `seqFloor` is the note's reserved slot (0 when none): the write
   * must land above it.
   */
  exclusiveSeqWrite<T>(write: (seqFloor: number) => Promise<T>): Promise<T>;
}

export interface InstantReadPromptState {
  /** The note's text when it is in the transcript before the prompt. */
  note: string | null;
  /** A note still being written: the agent is told one was shown, and the turn's rows start after this slot. */
  reservedSeq: number | null;
}

type Phase = "generating" | "persisting" | "done";

/**
 * `onLateFailure` receives a failure the turn can no longer see: the Instant
 * Read ledger write (`TokenUsagePersistenceError`, the only error the runner
 * rethrows) failing after the prompt was composed without it, or after the
 * turn was abandoned. Failing a turn whose reply is already streaming would
 * not record the spend either, so the caller logs it as an error.
 */
export function startInstantReadTurn(
  run: (persistSlot: () => Promise<InstantReadPersistSlot>) => Promise<AgentEventEnvelope | null>,
  onLateFailure: (error: unknown) => void = () => {},
): InstantReadTurn {
  let phase: Phase = "generating";
  let settled = false;
  let awaitedAtPrompt = false;
  let lateFailureReported = false;
  let note: string | null = null;
  let reservation: Promise<InstantReadPersistSlot> | null = null;
  let resolveReservation: ((slot: InstantReadPersistSlot) => void) | null = null;
  let reservedSeqFloor = 0;
  // One sequence-allocating write at a time: the note's "next" insert or a worker row.
  let writeTail: Promise<unknown> = Promise.resolve();
  const withWriteLock = <T>(write: () => Promise<T>): Promise<T> => {
    const running = writeTail.then(write, write);
    writeTail = running.catch(() => {});
    return running;
  };

  const reportLate = (error: unknown) => {
    if (lateFailureReported) return;
    lateFailureReported = true;
    onLateFailure(error);
  };
  const persistSlot = (): Promise<InstantReadPersistSlot> => {
    if (reservation) return reservation;
    return new Promise((resolve) => {
      void withWriteLock(async () => {
        // The prompt (or an abandon) is fixing the slot: follow it without holding the
        // lock, which the prompt's own sequence read needs next.
        if (reservation) {
          resolve(reservation);
          return;
        }
        phase = "persisting";
        resolve({ kind: "next" });
        // Held until the insert has finished (or failed).
        await result.catch(() => {});
      });
    });
  };
  const result = run(persistSlot).then(
    (envelope) => {
      phase = "done";
      if (envelope?.content && typeof envelope.content === "object") {
        const content = envelope.content as { kind?: unknown; text?: unknown };
        if (content.kind === AGENT_BOOT_NOTE_KIND_INSTANT_READ && typeof content.text === "string") {
          note = content.text;
        }
      }
    },
    (error: unknown) => {
      phase = "done";
      throw error;
    },
  );
  // Seen by the prompt when it awaited this; otherwise the turn has moved on.
  result.catch((error: unknown) => {
    if (settled && !awaitedAtPrompt) reportLate(error);
  });

  const reserve = () => {
    reservation ??= new Promise((resolve) => {
      resolveReservation = resolve;
    });
  };
  /** Fix the reserved slot once; later calls change nothing. */
  const decide = (slot: InstantReadPersistSlot) => {
    const resolve = resolveReservation;
    resolveReservation = null;
    resolve?.(slot);
  };

  return {
    persistSlot,
    async settleForProviderPrompt(latestSeq) {
      if (settled) return { note, reservedSeq: null };
      settled = true;
      if (phase !== "generating") {
        awaitedAtPrompt = true;
        await result;
        return { note, reservedSeq: null };
      }
      reserve();
      // Read under the write lock, so a worker row still being written cannot take the same number.
      const reservedSeq = await withWriteLock(async () => {
        let seq: number;
        try {
          seq = (await latestSeq()) + 1;
        } catch (error) {
          // No slot without a sequence number: the note is dropped, never left waiting
          // inside its claim (a pooled client and an advisory lock).
          decide({ kind: "skip" });
          throw error;
        }
        reservedSeqFloor = seq;
        decide({ kind: "reserved", seq });
        return seq;
      });
      return { note: null, reservedSeq };
    },
    async abandon() {
      if (!settled) {
        settled = true;
        if (phase !== "generating") {
          await result.catch(reportLate);
          return;
        }
        reserve();
      }
      // A reservation the prompt never fixed (its sequence read failed) is dropped too.
      decide({ kind: "skip" });
    },
    exclusiveSeqWrite(write) {
      return withWriteLock(() => write(reservedSeqFloor));
    },
  };
}
