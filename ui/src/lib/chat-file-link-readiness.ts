export type AssistantFileLinkReadiness = "inert" | "probe-only" | "post-write";

interface FileWriteSequence {
  seq: number;
  deletedAt: string | null;
}

interface AssistantFileLinkReadinessInput {
  messageSeq: number | null;
  file: FileWriteSequence | undefined;
  firstWriteSeq?: number | undefined;
  /** Seq of the message that opened the session's running turn; null when no turn is running. */
  activeTurnStartSeq: number | null;
}

interface TranscriptEnvelope {
  seq: number;
  subagentId?: string | null;
  content: {
    type: string;
    role?: unknown;
    path?: unknown;
    deletedAt?: unknown;
  };
}

/** First real write in each path's current live epoch; deletion resets it. */
export function firstFileWriteSeqByPath(envelopes: readonly TranscriptEnvelope[]): ReadonlyMap<string, number> {
  const firstByPath = new Map<string, number>();
  for (const envelope of envelopes) {
    const content = envelope.content;
    if (content.type !== "file_write" || typeof content.path !== "string") continue;
    if (content.deletedAt != null) {
      firstByPath.delete(content.path);
      continue;
    }
    if (firstByPath.has(content.path)) continue;
    firstByPath.set(content.path, envelope.seq);
  }
  return firstByPath;
}

/**
 * Every turn opens with a persisted root user message (a queued one is persisted
 * when its turn starts; a subagent's prompt is not a turn), so a reply before the
 * latest one belongs to a finished turn. Null when the session is not running a
 * turn; 0 when the opening message is not loaded, which keeps every reply's
 * unlisted links inert.
 */
export function activeTurnStartSeq(envelopes: readonly TranscriptEnvelope[], sessionTerminal: boolean): number | null {
  if (sessionTerminal) return null;
  let start = 0;
  for (const envelope of envelopes) {
    if (envelope.content.type === "message" && envelope.content.role === "user" && !envelope.subagentId) {
      start = Math.max(start, envelope.seq);
    }
  }
  return start;
}

/**
 * Only the running turn can still promise a file it has not written yet, so only
 * there does the order of message and first write matter: a mention before the
 * write stays inert until the write lands. A reply from a finished turn links any
 * file that exists now, whatever the order — its turn is over, and history is
 * loaded a page at a time, so the first write it would be compared with may be
 * on an earlier page (a later rewrite would then wrongly read as the first
 * write). A deleted file is never linked, and a finished turn keeps its probe for
 * an unlisted path.
 */
export function assistantFileLinkReadiness({
  messageSeq,
  file,
  firstWriteSeq,
  activeTurnStartSeq,
}: AssistantFileLinkReadinessInput): AssistantFileLinkReadiness {
  if (messageSeq === null) return "inert";
  const fromFinishedTurn = activeTurnStartSeq === null || messageSeq < activeTurnStartSeq;
  if (file) {
    if (file.deletedAt !== null) return "inert";
    if (fromFinishedTurn) return "post-write";
    return messageSeq <= (firstWriteSeq ?? file.seq) ? "inert" : "post-write";
  }
  return fromFinishedTurn ? "probe-only" : "inert";
}
