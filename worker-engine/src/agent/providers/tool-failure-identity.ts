import { createHash } from "node:crypto";
import type { ToolFailureClass, ToolFailureMetadata } from "./normalized-event.ts";

const FAILURE_IDENTITY_VERSION = "v1";
const MAX_FAILURE_SCAN_CHARS = 4_096;
const MAX_FAILURE_SCAN_VALUES = 32;
const MAX_STRUCTURAL_DEPTH = 4;
const FAILURE_VALUE_KEYS = ["error", "failure"] as const;
const FAILURE_CONTAINER_KEYS = ["output", "result"] as const;
const WORKSPACE_READ_TOOL_NAMES = new Set(["Read", "read", "read_file", "readToolCall"]);

export interface ToolFailureClassificationContext {
  toolName?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function isFailureValue(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false && value !== "";
}

function boundedFailureText(value: unknown): string {
  const parts: string[] = [];
  const seen = new Set<object>();
  let remainingChars = MAX_FAILURE_SCAN_CHARS;
  let remainingValues = MAX_FAILURE_SCAN_VALUES;

  function visit(current: unknown, depth: number): void {
    if (depth > MAX_STRUCTURAL_DEPTH || remainingChars <= 0 || remainingValues <= 0) return;
    remainingValues--;
    if (typeof current === "string" || typeof current === "number") {
      const text = String(current).slice(0, remainingChars);
      parts.push(text);
      remainingChars -= text.length;
      return;
    }
    const record = asRecord(current);
    if (!record || seen.has(record)) return;
    seen.add(record);
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      visit(record[key], depth + 1);
      if (remainingChars <= 0 || remainingValues <= 0) break;
    }
  }

  visit(value, 0);
  return parts.join(" ").toLowerCase();
}

function classifyFailure(
  text: string,
  nonZeroExitCode: boolean,
  context: ToolFailureClassificationContext,
): ToolFailureClass {
  if (/\b(?:timeout|timed out|deadline exceeded|etimedout)\b/.test(text)) return "timeout";
  if (/\b(?:dns|enotfound|eai_again|getaddrinfo|could not resolve|name or service not known)\b/.test(text))
    return "dns";
  if (/\b(?:tls|ssl|certificate|cert_has_expired|self-signed|unable to verify)\b/.test(text)) return "tls";
  if (/\b(?:cannot find module|module not found|no module named|err_module_not_found)\b/.test(text)) {
    return "missing_dependency";
  }
  if (context.toolName && isWorkspaceReadToolName(context.toolName) && /\bfile not found\b/.test(text)) {
    return "missing_file";
  }
  if (/\b(?:file not found|no such file or directory|enoent)\b/.test(text)) return "process_exit";
  return nonZeroExitCode ? "process_exit" : "unknown";
}

function metadata(failureClass: ToolFailureClass, text: string): ToolFailureMetadata {
  const canonical = text
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/g, "<id>")
    .replace(/\b\d+\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
  const suffix =
    failureClass === "unknown"
      ? `:${createHash("sha256")
          .update(canonical || "unknown")
          .digest("hex")
          .slice(0, 16)}`
      : "";
  return {
    failureClass,
    identity: `tool-failure:${FAILURE_IDENTITY_VERSION}:${failureClass}${suffix}`,
  };
}

/**
 * Detects documented structural failure keys without depending on generic text
 * traversal order. Only `error`, `failure`, `exitCode`, `output`, and `result`
 * participate, so large stdout cannot hide a terminal signal.
 */
export function failureMetadataFromPayload(
  payload: unknown,
  context: ToolFailureClassificationContext = {},
): ToolFailureMetadata | null {
  const texts: string[] = [];
  let nonZeroExitCode = false;
  let found = false;

  function visit(value: unknown, depth: number): void {
    if (depth > MAX_STRUCTURAL_DEPTH) return;
    const record = asRecord(value);
    if (!record) return;
    for (const key of FAILURE_VALUE_KEYS) {
      const failure = record[key];
      if (!isFailureValue(failure)) continue;
      found = true;
      texts.push(boundedFailureText(failure));
    }
    if (typeof record.exitCode === "number" && record.exitCode !== 0) {
      found = true;
      nonZeroExitCode = true;
    }
    for (const key of FAILURE_CONTAINER_KEYS) visit(record[key], depth + 1);
  }

  try {
    visit(payload, 0);
  } catch {
    return null;
  }
  if (!found) return null;
  const text = texts.join(" ");
  return metadata(classifyFailure(text, nonZeroExitCode, context), text);
}

/** Creates opaque metadata when an outer provider flag proves failure. */
export function fallbackFailureMetadata(
  payload: unknown,
  context: ToolFailureClassificationContext = {},
): ToolFailureMetadata {
  let text = "";
  try {
    text = boundedFailureText(payload);
  } catch {
    // Malformed provider values collapse to one opaque unknown identity.
  }
  return metadata(classifyFailure(text, false, context), text);
}

export function isWorkspaceReadToolName(toolName: string): boolean {
  return WORKSPACE_READ_TOOL_NAMES.has(toolName);
}
