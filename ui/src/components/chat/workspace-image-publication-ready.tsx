import { createContext, type ReactNode, useContext } from "react";
import type { AgentEventEnvelope, AgentSessionStatus } from "../../api/agent-session";

export interface WorkspaceImagePublicationReadySignal {
  nonce: number;
  sessionId: string;
  paths: readonly string[];
}

/**
 * The state of the chat's agent turn, as an image waiting for its file needs it.
 *
 * A file an agent writes during its turn reaches the project only when the
 * turn's workspace sync runs, after the reply that embeds it has already
 * rendered. While the turn runs, an image that cannot find its file is still
 * waiting for that sync, not missing; the turn's end is the moment to look again.
 */
export interface WorkspaceImagePublicationTurn {
  sessionId: string;
  /** A queued or running turn: it may still hand files to the project. */
  busy: boolean;
  /** The seq of the latest lifecycle event that ended the turn or paused it for a question; null before any. */
  endSeq: number | null;
}

/**
 * The lifecycle statuses that end or pause a turn. The turn's settlement writes
 * one after the turn's files reach the project. Two arrive earlier as well: a
 * question commits `awaiting_user` as it is asked, and a Stop commits
 * `interrupted` before the provider unwinds; the settlement then writes its own
 * event after the sync. Other statuses (queued, running, compacting, archived)
 * do not end a turn here.
 */
const TURN_END_STATUSES: ReadonlySet<AgentSessionStatus> = new Set<AgentSessionStatus>([
  "idle",
  "error",
  "interrupted",
  "awaiting_user",
]);

/** The latest turn-ending lifecycle event in a session's transcript, read from its tail. */
export function latestWorkspaceImageTurnEndSeq(envelopes: readonly AgentEventEnvelope[]): number | null {
  for (let index = envelopes.length - 1; index >= 0; index -= 1) {
    const envelope = envelopes[index];
    const payload = envelope?.content;
    if (envelope && payload?.type === "lifecycle" && TURN_END_STATUSES.has(payload.status)) return envelope.seq;
  }
  return null;
}

const WorkspaceImagePublicationReadyContext = createContext<WorkspaceImagePublicationReadySignal | null>(null);
const WorkspaceImagePublicationTurnContext = createContext<WorkspaceImagePublicationTurn | null>(null);

export function WorkspaceImagePublicationReadyProvider({
  signal,
  turn = null,
  children,
}: {
  signal: WorkspaceImagePublicationReadySignal | null;
  turn?: WorkspaceImagePublicationTurn | null;
  children: ReactNode;
}): ReactNode {
  return (
    <WorkspaceImagePublicationReadyContext.Provider value={signal}>
      <WorkspaceImagePublicationTurnContext.Provider value={turn}>
        {children}
      </WorkspaceImagePublicationTurnContext.Provider>
    </WorkspaceImagePublicationReadyContext.Provider>
  );
}

export function useWorkspaceImagePublicationReady(): WorkspaceImagePublicationReadySignal | null {
  return useContext(WorkspaceImagePublicationReadyContext);
}

/** `sessionId`'s turn state, or an idle turn with no end when no chat owns that session here. */
export function useWorkspaceImagePublicationTurn(sessionId: string): { busy: boolean; endSeq: number } {
  const turn = useContext(WorkspaceImagePublicationTurnContext);
  if (turn === null || turn.sessionId !== sessionId) return { busy: false, endSeq: 0 };
  return { busy: turn.busy, endSeq: turn.endSeq ?? 0 };
}
