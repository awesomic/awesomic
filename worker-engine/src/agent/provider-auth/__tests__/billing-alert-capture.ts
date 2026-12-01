/** The Sentry Issue title, pinned: an alert rule matches on it. */
const ISSUE_TITLE = "Studio provider account refused a turn for billing";

/** Error-level log lines carrying the alert title, captured from the logger's stderr writes. */
export function captureBillingAlerts(): { lines: Array<Record<string, unknown>>; restore(): void } {
  const lines: Array<Record<string, unknown>> = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    for (const line of text.split("\n")) {
      if (!line.includes(ISSUE_TITLE)) continue;
      lines.push(JSON.parse(line) as Record<string, unknown>);
    }
    return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  return {
    lines,
    restore() {
      process.stderr.write = original;
    },
  };
}
