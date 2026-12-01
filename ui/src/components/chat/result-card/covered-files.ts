import { pickResult, type TurnResult } from "../../../api/turn-result";
import { drawsResultCard, replyAlreadyShowsResult, resultShowsFile } from "./result-copy";

/** The part of a transcript row this needs; a structural subset of the conversation items. */
interface ResultBearingItem {
  type: string;
  id?: string;
  role?: string;
  text?: string;
  sourceSessionId?: string;
  result?: TurnResult | undefined;
}

export interface DrawnResultCard {
  messageId: string;
  sessionId: string;
  result: TurnResult;
  /** The reply already shows these pictures (inline or as generated-image cards): the card keeps its actions, not the media. */
  mediaShown: boolean;
}

const NO_PATHS: ReadonlySet<string> = new Set();

/**
 * The result cards the transcript draws, oldest first. A result that arrived
 * live (not yet on the reloaded row) counts too. A result whose pictures the
 * reply already shows inline still counts (it keeps its thumbs and next steps)
 * but is marked `mediaShown`: it draws no picture a second time.
 */
export function drawnResultCards(
  items: readonly ResultBearingItem[],
  liveResults: Readonly<Record<string, TurnResult>>,
  generatedImagePaths: ReadonlySet<string> = NO_PATHS,
): DrawnResultCard[] {
  const cards: DrawnResultCard[] = [];
  for (const item of items) {
    if (item.type !== "message" || item.role !== "assistant" || !item.sourceSessionId || !item.id) continue;
    const result = pickResult(liveResults[item.id], item.result);
    if (!result || !drawsResultCard(result)) continue;
    const mediaShown = replyAlreadyShowsResult(result, item.text ?? "", generatedImagePaths);
    cards.push({ messageId: item.id, sessionId: item.sourceSessionId, result, mediaShown });
  }
  return cards;
}

/** The part of a transcript row or live message this needs. */
export interface CoverageRow {
  id: string;
  type: string;
  role?: string | undefined;
  path?: string | undefined;
}

/**
 * The file rows a drawn result card replaces: the files the card shows that were written in the same turn.
 * A turn runs from a user message to the next one, so narration between writes, and a file row that lands
 * after the reply, still belong to it. A later turn that deletes or rewrites the same path keeps its own row,
 * since it draws no card for it.
 */
export function coveredFileRowIds(
  rows: readonly CoverageRow[],
  cards: readonly DrawnResultCard[],
): ReadonlySet<string> {
  // A card without its media replaces no file row: the reply shows those pictures itself.
  const resultByReply = new Map(
    cards.filter((card) => !card.mediaShown).map((card) => [card.messageId, card.result] as const),
  );
  const covered = new Set<string>();
  let files: { id: string; path: string }[] = [];
  let results: TurnResult[] = [];
  const endTurn = () => {
    for (const file of files) if (results.some((result) => resultShowsFile(result, file.path))) covered.add(file.id);
    files = [];
    results = [];
  };
  for (const row of rows) {
    if ((row.type === "file" || row.type === "file_write") && row.path) {
      files.push({ id: row.id, path: row.path });
    } else if (row.type === "message") {
      if (row.role === "assistant") {
        const result = resultByReply.get(row.id);
        if (result) results.push(result);
      } else {
        endTurn();
      }
    }
  }
  endTurn();
  return covered;
}

/** The reply holding the newest drawn card, the only one that offers next steps. */
export function latestResultMessageId(cards: readonly DrawnResultCard[]): string | null {
  return cards.at(-1)?.messageId ?? null;
}

/** The reply holding the oldest drawn card: the one that gets the small celebration. */
export function firstResultMessageId(cards: readonly DrawnResultCard[]): string | null {
  return cards[0]?.messageId ?? null;
}
