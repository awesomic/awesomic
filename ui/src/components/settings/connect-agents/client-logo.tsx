import type { ComponentType } from "react";
import { ClaudeCodeIcon, CodexIcon, CursorBrandIcon, McpIcon, OpenAIBrandIcon } from "@/components/icons";
import type { ConnectClient } from "../connect-agent-guides";

export type BrandIcon = ComponentType<{ className?: string }>;

export const CONNECT_CLIENT_LOGOS: Record<ConnectClient, BrandIcon> = {
  Claude: ClaudeCodeIcon,
  ChatGPT: OpenAIBrandIcon,
  "Claude Code": ClaudeCodeIcon,
  Cursor: CursorBrandIcon,
  Codex: CodexIcon,
  "Any MCP client": McpIcon,
};

export function ClientLogo({ client, className = "size-5" }: { client: ConnectClient; className?: string }) {
  const Icon = CONNECT_CLIENT_LOGOS[client];
  return (
    <span data-client-logo={client} aria-hidden="true">
      <Icon className={className} />
    </span>
  );
}

export function connectClientFromLabel(label: string): ConnectClient | null {
  const normalized = label.toLowerCase();
  if (normalized.includes("claude code")) return "Claude Code";
  if (normalized.includes("claude")) return "Claude";
  if (normalized.includes("chatgpt") || normalized.includes("openai")) return "ChatGPT";
  if (normalized.includes("cursor")) return "Cursor";
  if (normalized.includes("codex")) return "Codex";
  if (normalized.includes("mcp")) return "Any MCP client";
  return null;
}
