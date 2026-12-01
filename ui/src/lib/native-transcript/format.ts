import type { AgentEventEnvelope } from "../../api/agent-session";
import { normalizeToolActivity } from "../tool-activity";
import { projectToolPayload } from "../tool-payload-preview";
import { stripAnsi } from "./strip-ansi";

export type NativeLineKind = "meta" | "thinking" | "command" | "output" | "message" | "user" | "error";

export interface NativeLine {
  id: string;
  kind: NativeLineKind;
  text: string;
}

const OUTPUT_MAX_LINES = 200;
const OUTPUT_MAX_CHARS = 16_384;
const OUTPUT_TRUNCATION_MARKER = "\n… output truncated";

export function formatNativeTranscript(input: {
  envelopes: readonly AgentEventEnvelope[];
  streamingMessages: ReadonlyMap<string, string>;
}): NativeLine[] {
  const lines: NativeLine[] = [];
  const seenModels = new Set<string>();

  for (const envelope of input.envelopes) {
    const content = envelope.content;

    if (content.type === "lifecycle") {
      pushModelLine(lines, seenModels, envelope.id, content.providerInit?.model ?? content.usage?.model);
      const tokenLine = formatTokenUsage(content.usage);
      if (tokenLine) lines.push({ id: `${envelope.id}:tokens`, kind: "meta", text: tokenLine });
      continue;
    }

    if (content.type === "message") {
      pushModelLine(lines, seenModels, envelope.id, content.model);
      lines.push({
        id: envelope.id,
        kind: content.role === "user" ? "user" : "message",
        text: content.role === "user" ? `> ${content.text}` : content.text,
      });
      continue;
    }

    if (content.type === "thinking") {
      lines.push({ id: envelope.id, kind: "thinking", text: content.text });
      continue;
    }

    if (content.type === "tool_use" && normalizeToolActivity(content.toolName).category === "command") {
      const command = commandFromInput(content.input);
      if (command) {
        // Same secret-redaction boundary as the studio evidence path.
        const projected = projectToolPayload(command, { toolName: content.toolName, section: "input" });
        lines.push({ id: envelope.id, kind: "command", text: `$ ${projected.text}` });
      }
      continue;
    }

    if (content.type === "tool_result") {
      // Strip ANSI before projection so escape bytes cannot split a secret
      // across the redaction patterns, then project through the same
      // sanitizer the studio evidence path uses.
      const raw = typeof content.output === "string" ? stripAnsi(content.output) : content.output;
      const projected = projectToolPayload(raw, { toolName: "", section: "result" });
      const text = boundOutput(stripAnsi(projected.text));
      if (text) {
        lines.push({
          id: envelope.id,
          kind: content.isError ? "error" : "output",
          text: content.isError ? `error: ${text}` : text,
        });
      }
      continue;
    }

    if (content.type === "error") {
      lines.push({ id: envelope.id, kind: "error", text: `error: ${content.message}` });
    }
  }

  for (const [messageId, text] of input.streamingMessages) {
    if (text) lines.push({ id: `streaming:${messageId}`, kind: "message", text });
  }

  return lines;
}

function pushModelLine(
  lines: NativeLine[],
  seenModels: Set<string>,
  envelopeId: string,
  model: string | undefined,
): void {
  if (!model || seenModels.has(model)) return;
  seenModels.add(model);
  lines.push({ id: `${envelopeId}:model`, kind: "meta", text: `model: ${model}` });
}

function formatTokenUsage(
  usage:
    | {
        inputTokens?: number | undefined;
        outputTokens?: number | undefined;
        cacheReadInputTokens?: number | undefined;
        cacheCreationInputTokens?: number | undefined;
        reasoningTokens?: number | undefined;
      }
    | undefined,
): string | null {
  if (!usage) return null;
  const tokenValues = [
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadInputTokens,
    usage.cacheCreationInputTokens,
    usage.reasoningTokens,
  ].filter((value): value is number => typeof value === "number");
  if (tokenValues.length === 0) return null;
  return `tokens: ${tokenValues.reduce((total, value) => total + value, 0).toLocaleString("en-US")}`;
}

function commandFromInput(input: unknown): string | null {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  const command = record.command ?? record.cmd;
  return typeof command === "string" ? command : null;
}

function boundOutput(text: string): string {
  const lines = text.split("\n");
  const lineBounded = lines.length > OUTPUT_MAX_LINES ? lines.slice(0, OUTPUT_MAX_LINES).join("\n") : text;
  if (lineBounded.length <= OUTPUT_MAX_CHARS && lines.length <= OUTPUT_MAX_LINES) return lineBounded;
  return `${lineBounded.slice(0, OUTPUT_MAX_CHARS)}${OUTPUT_TRUNCATION_MARKER}`;
}
