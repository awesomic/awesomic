import { useState } from "react";
import type { McpServer } from "@/api/mcp";
import { resolveAgentToolLogo } from "@/lib/agent-tool-logos";

interface AgentToolLogoProps {
  tool: Pick<McpServer, "slug" | "displayName" | "sourceUrl" | "sourceRepo" | "registryMetadata">;
  size?: "sm" | "md";
}

export function AgentToolLogo({ tool, size = "md" }: AgentToolLogoProps) {
  const [imgError, setImgError] = useState(false);
  const logo = resolveAgentToolLogo(tool);
  const sizeClass = size === "sm" ? "size-9" : "size-10";
  const imageClass = size === "sm" ? "size-5" : "size-6";
  const logoSrc = logo.src && !imgError ? logo.src : null;
  const showFallback = !logoSrc;

  return (
    <span
      className={`${sizeClass} inline-flex shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-background text-xs font-semibold text-muted-foreground shadow-xs`}
      aria-hidden
    >
      {logoSrc ? (
        <img
          src={logoSrc}
          alt=""
          className={`${imageClass} object-contain`}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setImgError(true)}
        />
      ) : null}
      <span hidden={!showFallback}>{logo.fallback}</span>
    </span>
  );
}
