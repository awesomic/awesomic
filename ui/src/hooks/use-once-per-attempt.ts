import { useEffect, useRef } from "react";

/**
 * Starts one request per `attempt` and applies its result in whichever mount is live. React strict
 * mode runs an effect, cleans it up and runs it again: the request is kept in a ref so the second run
 * attaches to the first one's promise instead of opening another (each one can capture a payment or
 * open a Stripe session), and the first run's cleanup never drops the answer. `start` must not reject:
 * map failures to a result.
 */
export function useOncePerAttempt<T>(
  attempt: number,
  enabled: boolean,
  start: () => Promise<T>,
  apply: (result: T) => void,
) {
  const inflight = useRef<{ attempt: number; promise: Promise<T> } | null>(null);
  const latest = useRef({ start, apply });
  latest.current = { start, apply };

  useEffect(() => {
    if (!enabled) return;
    if (inflight.current?.attempt !== attempt) inflight.current = { attempt, promise: latest.current.start() };
    let live = true;
    void inflight.current.promise.then((result) => {
      if (live) latest.current.apply(result);
    });
    return () => {
      live = false;
    };
  }, [attempt, enabled]);
}
