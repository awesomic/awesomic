import { ValidationError } from "@/shared/index.ts";

export const MCP_CAPABILITY_CLASSES = [
  "read",
  "search",
  "draft",
  "write",
  "publish",
  "schedule",
  "delete",
  "admin",
] as const;
export const MCP_PERMISSION_POLICIES = ["always_allow", "always_ask", "always_deny"] as const;

export type McpCapabilityClass = (typeof MCP_CAPABILITY_CLASSES)[number];
export type McpPermissionPolicy = (typeof MCP_PERMISSION_POLICIES)[number];

export interface McpToolManifestItem {
  name: string;
  label: string;
  capabilityClass: McpCapabilityClass;
  defaultPolicy: McpPermissionPolicy;
  description?: string;
  externalSystem?: string;
  dataSensitivity?: "low" | "medium" | "high";
  reversible?: boolean;
  idempotent?: boolean;
}

const TOOL_NAME_REGEX = /^[a-zA-Z0-9_.:-]+$/;

/** A single MCP server may contribute at most this many tools to one manifest. */
export const MCP_MANIFEST_MAX_TOOLS = 100;
/** Human-readable manifest strings are truncated to this many characters. */
export const MCP_MANIFEST_MAX_TEXT_CHARS = 512;

/**
 * Manifest text is provider input rendered into agent prompts. Every C0/C1
 * control character except newline and tab collapses to a space, so a remote
 * server cannot smuggle terminal or framing bytes into a prompt line.
 */
export function isMcpManifestControlChar(char: string): boolean {
  if (char === "\n" || char === "\t") return false;
  const code = char.charCodeAt(0);
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

export function isValidMcpToolName(value: unknown): value is string {
  return typeof value === "string" && TOOL_NAME_REGEX.test(value);
}

/**
 * The tools a custom app keeps from a server that lists more than one manifest may hold: the
 * first MCP_MANIFEST_MAX_TOOLS of the probe's name-sorted list (#5171). Registration and Test
 * connection both read this, so the tools a save left out are never reported as drift.
 */
export function keptCustomMcpToolNames(toolNames: readonly string[]): string[] {
  return toolNames.slice(0, MCP_MANIFEST_MAX_TOOLS);
}

export function parseMcpToolManifest(raw: unknown, context = "tool_manifest"): McpToolManifestItem[] {
  const value = typeof raw === "string" ? parseJson(raw, context) : raw;
  if (!Array.isArray(value)) {
    throw new ValidationError(`${context} must be an array`);
  }
  if (value.length > MCP_MANIFEST_MAX_TOOLS) {
    throw new ValidationError(`${context} must list ${MCP_MANIFEST_MAX_TOOLS} tools or fewer`);
  }
  return value.map((item, index) => parseManifestItem(item, `${context}[${index}]`));
}

/** Collapse control characters and cap length; the caller decides emptiness. */
export function sanitizeManifestText(value: string): string {
  return Array.from(value.slice(0, MCP_MANIFEST_MAX_TEXT_CHARS), (char) =>
    isMcpManifestControlChar(char) ? " " : char,
  ).join("");
}

/**
 * Single-line prompt text: manifest sanitizing plus whitespace collapse, so a
 * name interpolated into an agent prompt line cannot add lines or padding.
 */
export function sanitizePromptText(value: string): string {
  return sanitizeManifestText(value).replace(/\s+/g, " ").trim();
}

export function mcpToolNamesMatch(
  actualToolNames: readonly string[],
  expectedToolNames: readonly string[],
  options: { allowSuperset?: boolean } = {},
): boolean {
  if (options.allowSuperset) {
    const actual = new Set(actualToolNames);
    return expectedToolNames.every((name) => actual.has(name));
  }
  if (actualToolNames.length !== expectedToolNames.length) return false;
  const actual = [...actualToolNames].sort((a, b) => a.localeCompare(b));
  const expected = [...expectedToolNames].sort((a, b) => a.localeCompare(b));
  return actual.every((value, index) => value === expected[index]);
}

function parseManifestItem(raw: unknown, context: string): McpToolManifestItem {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError(`${context} must be an object`);
  }
  const item = raw as Record<string, unknown>;
  const name = item.name;
  const label = item.label ?? item.friendly_label;
  const capabilityClass = item.capability_class ?? item.capabilityClass;
  const defaultPolicy = item.default_policy ?? item.defaultPolicy;

  if (!isValidMcpToolName(name)) {
    throw new ValidationError(`${context}.name must be a stable MCP tool name`);
  }
  const sanitizedLabel = typeof label === "string" ? sanitizeManifestText(label).trim() : "";
  if (sanitizedLabel.length === 0) {
    throw new ValidationError(`${context}.label must be a non-empty string`);
  }
  if (!isCapabilityClass(capabilityClass)) {
    throw new ValidationError(`${context}.capability_class is invalid`);
  }
  if (!isPermissionPolicy(defaultPolicy)) {
    throw new ValidationError(`${context}.default_policy is invalid`);
  }

  return {
    name,
    label: sanitizedLabel,
    capabilityClass,
    defaultPolicy,
    ...(typeof item.description === "string" ? { description: sanitizeManifestText(item.description) } : {}),
    ...(typeof item.external_system === "string" ? { externalSystem: item.external_system } : {}),
    ...(typeof item.externalSystem === "string" ? { externalSystem: item.externalSystem } : {}),
    ...(isDataSensitivity(item.data_sensitivity) ? { dataSensitivity: item.data_sensitivity } : {}),
    ...(isDataSensitivity(item.dataSensitivity) ? { dataSensitivity: item.dataSensitivity } : {}),
    ...(typeof item.reversible === "boolean" ? { reversible: item.reversible } : {}),
    ...(typeof item.idempotent === "boolean" ? { idempotent: item.idempotent } : {}),
  };
}

function parseJson(raw: string, context: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new ValidationError(`${context} must be valid JSON`);
  }
}

function isCapabilityClass(value: unknown): value is McpCapabilityClass {
  return typeof value === "string" && (MCP_CAPABILITY_CLASSES as readonly string[]).includes(value);
}

function isPermissionPolicy(value: unknown): value is McpPermissionPolicy {
  return typeof value === "string" && (MCP_PERMISSION_POLICIES as readonly string[]).includes(value);
}

function isDataSensitivity(value: unknown): value is "low" | "medium" | "high" {
  return value === "low" || value === "medium" || value === "high";
}
