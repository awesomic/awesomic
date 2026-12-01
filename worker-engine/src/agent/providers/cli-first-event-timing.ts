import { createLogger } from "@/shared/logger.ts";
import { TURN_TIMING_FIELD_NAMES } from "../turn-timing.ts";
import type { NormalizedEvent } from "./normalized-event.ts";
import type { ProviderRunOpts } from "./provider.ts";

const log = createLogger("cli-first-event-timing");

type TimingOpts = Pick<ProviderRunOpts, "timingMarks">;

function markSpawnToFirstEvent(opts: TimingOpts, spawnedAt: number | null): void {
  if (spawnedAt === null) return;
  try {
    opts.timingMarks?.mark(TURN_TIMING_FIELD_NAMES.cliSpawnToFirstEventMs, Math.max(0, Date.now() - spawnedAt));
  } catch (error) {
    log.warn("CLI first-event timing mark failed", { error: String(error) });
  }
}

export interface CliFirstEventMark {
  /** Call as each CLI process is spawned; it restarts the clock and re-arms the mark. */
  spawned(): void;
  /** Call on every event a CLI produced; only the first per spawn records. */
  observe(): void;
}

/**
 * Records `cli_spawn_to_first_event_ms`: from a CLI spawn to that process's first
 * normalized event. A sandbox lane observes at parse time, before it holds a
 * resume's init prelude back, so the mark is spawn → the CLI's own
 * `system/init` on fresh and resumed turns alike. Each spawn re-arms it, and the
 * turn's timing keeps the last write, so when a stale resume is retried the
 * retry's own init replaces the failed attempt's: the failed attempt's time is
 * never counted, whether or not it got as far as an init.
 */
export function createCliFirstEventMark(opts: TimingOpts): CliFirstEventMark {
  let spawnedAt: number | null = null;
  let recorded = false;
  return {
    spawned() {
      spawnedAt = Date.now();
      recorded = false;
    },
    observe() {
      if (recorded) return;
      recorded = true;
      markSpawnToFirstEvent(opts, spawnedAt);
    },
  };
}

/** The same mark for a lane that holds nothing back and spawns once: observed as each event is yielded. */
export async function* withCliFirstEventTiming(
  events: AsyncIterable<NormalizedEvent>,
  opts: TimingOpts,
  startedAt: () => number | null,
): AsyncGenerator<NormalizedEvent> {
  let recorded = false;
  for await (const event of events) {
    if (!recorded) {
      recorded = true;
      markSpawnToFirstEvent(opts, startedAt());
    }
    yield event;
  }
}
