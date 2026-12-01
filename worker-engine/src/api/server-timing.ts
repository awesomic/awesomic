/**
 * Per-step durations for a `Server-Timing` response header: step names and milliseconds only, never
 * request data. Steps keep the order they started in; `total` closes the list.
 */
export function createServerTiming() {
  const started = performance.now();
  const steps: Array<{ name: string; ms: number | null; params?: string }> = [];
  return {
    async time<T>(name: string, work: () => Promise<T>): Promise<T> {
      const step = { name, ms: null as number | null };
      steps.push(step);
      const stepStarted = performance.now();
      try {
        return await work();
      } finally {
        step.ms = performance.now() - stepStarted;
      }
    },
    /** A duration measured elsewhere, such as a wait inside a step. */
    record(name: string, ms: number): void {
      steps.push({ name, ms });
    },
    /** Entries an upstream server reported, renamed with `prefix`; see {@see upstreamTimings}. */
    relay(entries: readonly UpstreamTiming[], prefix: string): void {
      for (const entry of entries) steps.push({ name: `${prefix}${entry.name}`, ms: null, params: entry.params });
    },
    header(): string {
      return [...steps, { name: "total", ms: performance.now() - started }]
        .flatMap((step) => {
          if ("params" in step && step.params !== undefined) return [`${step.name};${step.params}`];
          return step.ms === null ? [] : [`${step.name};dur=${step.ms.toFixed(1)}`];
        })
        .join(", ");
    },
  };
}

export type ServerTiming = ReturnType<typeof createServerTiming>;

interface UpstreamTiming {
  name: string;
  /** `dur=` and `desc=` only, as the upstream wrote them. */
  params: string;
}

const UPSTREAM_PARAM = /^(dur=\d+(?:\.\d+)?|desc="[\w.-]{0,32}"|desc=[\w.-]{1,32})$/;

/**
 * Parses an upstream `Server-Timing` header once, at the boundary: only the named entries, and only
 * their numeric `dur` and short `desc`. Anything else is dropped, so nothing upstream can inject text.
 */
export function upstreamTimings(header: string | null, names: readonly string[]): UpstreamTiming[] {
  if (!header) return [];
  return header.split(",").flatMap((raw) => {
    const [name = "", ...rest] = raw
      .trim()
      .split(";")
      .map((part) => part.trim());
    if (!names.includes(name)) return [];
    const params = rest.filter((param) => UPSTREAM_PARAM.test(param));
    return params.length > 0 ? [{ name, params: params.join(";") }] : [];
  });
}
