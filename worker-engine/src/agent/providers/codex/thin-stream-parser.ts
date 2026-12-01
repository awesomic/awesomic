/** Reframes Codex CLI JSONL chunks and delegates event semantics to the classic mapper. */
import type { NormalizedEvent } from "../normalized-event.ts";
import { type CodexCliUnreadStdout, createCodexCliStdoutLines } from "./cli-stdout-lines.ts";
import { type CodexCliTerminalEvent, createCodexCliTerminalState, observeCodexCliEvent } from "./cli-terminal-state.ts";
import { type CodexEventMapperOptions, mapCodexJsonEvent } from "./event-mapper.ts";

/** Event-shape counts only — never provider text — for an incomplete-turn report. */
export interface ThinCodexStreamProbe {
  eventsParsed: number;
  itemsStarted: number;
  itemsCompleted: number;
  lastEventTypes: string[];
}

export interface ThinCodexStreamParser {
  push(chunk: string): NormalizedEvent[];
  flush(): NormalizedEvent[];
  terminalEvent(): CodexCliTerminalEvent | null;
  probe(): ThinCodexStreamProbe;
  /** Counts of the lines it could not read, or null when every line was an event. */
  unread(): CodexCliUnreadStdout | null;
}

const PROBE_LAST_EVENT_TYPES = 8;

/** Only a short identifier passes, so text a provider put in a type field is never logged. */
function probeTypeName(value: unknown): string {
  if (typeof value !== "string") return "";
  return /^[a-z0-9_.]{1,40}$/.test(value) ? value : "other";
}

function probeEventType(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const event = raw as Record<string, unknown>;
  const type = probeTypeName(event.type);
  const item = event.item && typeof event.item === "object" ? (event.item as Record<string, unknown>) : null;
  return item && typeof item.type === "string" ? `${type}:${probeTypeName(item.type)}` : type;
}

export interface ThinCodexStreamParserOptions extends CodexEventMapperOptions {
  /** Plain-text stdout only: a cut `{` record carries project paths and is only counted. */
  onDiagnosticLine?(line: string): void;
}

export function createThinCodexStreamParser(options: ThinCodexStreamParserOptions = {}): ThinCodexStreamParser {
  const terminalState = createCodexCliTerminalState();
  const stdoutLines = createCodexCliStdoutLines();
  const { onDiagnosticLine, ...mapperOptions } = options;
  let buffer = "";
  const probe: ThinCodexStreamProbe = { eventsParsed: 0, itemsStarted: 0, itemsCompleted: 0, lastEventTypes: [] };

  const parseLine = (line: string): NormalizedEvent[] => {
    const trimmed = line.replace(/\r$/, "").trim();
    if (!trimmed) return [];
    const read = stdoutLines.read(trimmed);
    if (read.kind === "text") onDiagnosticLine?.(trimmed);
    if (read.kind !== "event") return [];
    const raw = read.raw;
    const eventType = probeEventType(raw);
    probe.eventsParsed += 1;
    if (eventType.startsWith("item.started")) probe.itemsStarted += 1;
    if (eventType.startsWith("item.completed")) probe.itemsCompleted += 1;
    probe.lastEventTypes = [...probe.lastEventTypes, eventType].slice(-PROBE_LAST_EVENT_TYPES);
    observeCodexCliEvent(terminalState, raw);
    return mapCodexJsonEvent(raw, mapperOptions);
  };

  return {
    push(chunk: string): NormalizedEvent[] {
      buffer += chunk;
      const events: NormalizedEvent[] = [];
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        events.push(...parseLine(buffer.slice(0, newline)));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
      return events;
    },
    flush(): NormalizedEvent[] {
      if (!buffer) return [];
      const tail = buffer;
      buffer = "";
      return parseLine(tail);
    },
    terminalEvent: () => terminalState.terminalEvent,
    probe: () => ({ ...probe, lastEventTypes: [...probe.lastEventTypes] }),
    unread: () => stdoutLines.unread(),
  };
}
