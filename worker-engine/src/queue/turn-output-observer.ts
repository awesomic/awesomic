/**
 * The files a turn's output points at, collected from its events as they
 * stream: the paths its replies show or link (`replyReferencedWorkspacePathsOfEvent`)
 * and the images the imagegen MCP saved (`createMcpGeneratedImageExtractor`).
 * A Drive turn end mirrors both into Files first, so the chat can load them
 * (`prepareDriveTurnSettlement`). Each source keeps at most
 * `MAX_REPLY_REFERENCED_PATHS` paths.
 */

import { MAX_REPLY_REFERENCED_PATHS, replyReferencedWorkspacePathsOfEvent } from "@/agent/reply-referenced-paths.ts";
import { createMcpGeneratedImageExtractor } from "@/monitoring/mcp-generated-video-extractor.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";

export interface TurnOutputPaths {
  replyReferencedPaths: string[];
  generatedImagePaths: string[];
}

export interface TurnOutputObserver {
  observe(env: AgentEventEnvelope): void;
  paths(): TurnOutputPaths;
}

function addCapped(into: Set<string>, paths: readonly string[]): void {
  for (const path of paths) {
    if (into.size >= MAX_REPLY_REFERENCED_PATHS) return;
    into.add(path);
  }
}

export function createTurnOutputObserver(): TurnOutputObserver {
  const replyReferenced = new Set<string>();
  const generatedImages = new Set<string>();
  const imageExtractor = createMcpGeneratedImageExtractor();
  return {
    observe(env) {
      // Always observed: a capped set must still close each image tool call it opened.
      addCapped(generatedImages, imageExtractor.observe(env));
      if (replyReferenced.size < MAX_REPLY_REFERENCED_PATHS) {
        addCapped(replyReferenced, replyReferencedWorkspacePathsOfEvent(env));
      }
    },
    paths: () => ({ replyReferencedPaths: [...replyReferenced], generatedImagePaths: [...generatedImages] }),
  };
}
