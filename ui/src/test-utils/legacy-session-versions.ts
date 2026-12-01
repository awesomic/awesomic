import type { AgentEventEnvelope } from "@/api/agent-session";
import { pickArtifactAtRange } from "@/components/task/session-version-picker-helpers";

/**
 * Test oracle: the version list the chat page used to build from the whole
 * replayed transcript. Production now reads versions from `/session`; parity
 * tests compare against this.
 */
export interface SessionVersionEntry {
  index: number;
  seq: number;
  createdAt: string;
  resolvedPath: string | null;
}

export function buildVersions(envelopes: readonly AgentEventEnvelope[]): SessionVersionEntry[] {
  const ordered = [...envelopes].sort((a, b) => a.seq - b.seq);
  const userMessages: { seq: number; createdAt: string }[] = [];
  for (const env of ordered) {
    if (env.content.type === "message" && env.content.role === "user") {
      userMessages.push({ seq: env.seq, createdAt: env.createdAt });
    }
  }
  if (userMessages.length === 0) return [];

  return userMessages.map((msg, i) => {
    const next = userMessages[i + 1];
    const upperSeq = next?.seq ?? Number.POSITIVE_INFINITY;
    return {
      index: i,
      seq: msg.seq,
      createdAt: msg.createdAt,
      resolvedPath: pickArtifactAtRange(ordered, msg.seq, upperSeq),
    };
  });
}

/**
 * 1-based number of the latest generation (= number of user-message boundaries).
 * Comments are stamped with the version they were left on; a new generation
 * bumps this so old comments don't leak onto it. Always ≥ 1.
 */
export function latestVersionNumber(versions: readonly SessionVersionEntry[]): number {
  return Math.max(1, versions.length);
}
