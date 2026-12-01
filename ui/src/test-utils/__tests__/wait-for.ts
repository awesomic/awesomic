import { act } from "react";

export async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  options: { timeoutMs?: number; intervalMs?: number; label: string },
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const intervalMs = options.intervalMs ?? 10;
  const deadline = performance.now() + timeoutMs;

  while (performance.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  if (await predicate()) return;
  throw new Error(`waitFor(${options.label}) timed out after ${timeoutMs}ms`);
}

export async function waitForAct(
  predicate: () => boolean,
  options: { label: string; timeoutMs?: number },
): Promise<void> {
  await waitFor(
    async () => {
      let complete = false;
      await act(async () => {
        complete = predicate();
        if (!complete) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          await flushMicrotasks();
          complete = predicate();
        }
      });
      return complete;
    },
    { ...options, intervalMs: 0 },
  );
}
