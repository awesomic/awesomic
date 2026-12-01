import { useMemo } from "react";
import type { AgentEventEnvelope } from "../../../api/agent-session";
import { useMessageResultStore } from "../../../stores/message-result-store";
import { coveredFileRowIds, drawnResultCards } from "./covered-files";
import { useResultCardSlots } from "./use-result-card-slots";

/**
 * Everything the session on screen owes the result cards: which replies draw one (stored or live),
 * which file rows those cards replace, and which reply holds the newest card (next steps) and the
 * oldest (confetti). Returns the covered row ids; `AgentChatView` only passes them to its rows.
 */
export function useLiveResultCards(
  taskId: string | undefined,
  envelopes: readonly AgentEventEnvelope[],
  generatedImageWorkspacePaths: ReadonlySet<string>,
): ReadonlySet<string> {
  const liveResults = useMessageResultStore((state) => state.byMessageId);
  const resultCards = useMemo(
    () =>
      drawnResultCards(
        envelopes.flatMap((envelope) =>
          envelope.content.type === "message" && envelope.content.role === "assistant"
            ? [
                {
                  type: "message",
                  id: envelope.id,
                  role: "assistant",
                  text: envelope.content.text,
                  sourceSessionId: envelope.sessionId,
                  result: envelope.content.result,
                },
              ]
            : [],
        ),
        liveResults,
        generatedImageWorkspacePaths,
      ),
    [envelopes, liveResults, generatedImageWorkspacePaths],
  );
  const coveredFiles = useMemo(
    () =>
      coveredFileRowIds(
        envelopes.map((envelope) => ({
          id: envelope.id,
          type: envelope.content.type,
          role: envelope.content.type === "message" ? envelope.content.role : undefined,
          path: envelope.content.type === "file_write" ? envelope.content.path : undefined,
        })),
        resultCards,
      ),
    [envelopes, resultCards],
  );
  useResultCardSlots(taskId, resultCards, "live");
  return coveredFiles;
}
