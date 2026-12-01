import {
  adjustInsertionIndexForTextEdit,
  type ConsumedSkillPlacement,
  consumeSkillSlashTokens,
  findSkillSlashToken,
} from "../../lib/skill-slash";

export interface PromptDocumentAtom {
  id: string;
  /** UTF-16 code-unit offset into PromptDocument.text. */
  insertAt: number;
}

export interface PromptDocument {
  text: string;
  /** Document order is authoritative, including for atoms at the same offset. */
  atoms: PromptDocumentAtom[];
}

export interface PromptDocumentSelection {
  start: number;
  end: number;
  /** For a collapsed caret, identifies the same-offset atom immediately before it. */
  afterAtomId?: string;
}

export interface PromptDocumentCaret {
  insertAt: number;
  /** Lets the DOM adapter restore a caret after same-offset atom hosts. */
  afterAtomId?: string;
}

export interface PromptDocumentEdit {
  document: PromptDocument;
  caret: PromptDocumentCaret;
}

export interface PromptDocumentState<TPayload, TUpload> {
  document: PromptDocument;
  /** ID-keyed registries deliberately carry no placement or ordering contract. */
  payloadById: Readonly<Record<string, TPayload>>;
  uploadById: Readonly<Record<string, TUpload>>;
}

export interface JoinedPromptDocumentAtom<TPayload, TUpload> extends PromptDocumentAtom {
  payload: TPayload;
  upload: TUpload;
}

export type PromptDocumentJoinResult<TPayload, TUpload> =
  | {
      ok: true;
      atoms: JoinedPromptDocumentAtom<TPayload, TUpload>[];
    }
  | {
      ok: false;
      missingPayloadIds: string[];
      missingUploadIds: string[];
    };

export interface ConsumedPromptDocument {
  document: PromptDocument;
  slugs: string[];
  placements: ConsumedSkillPlacement[];
}

export function createPromptDocument(text = "", atoms: readonly PromptDocumentAtom[] = []): PromptDocument {
  return normalizePromptDocument({ text, atoms: [...atoms] });
}

/**
 * Repair a document at its pure-model boundary. Text remains exact; atom IDs
 * are unique, offsets are valid Unicode boundaries, and placement order is stable.
 */
export function normalizePromptDocument(document: PromptDocument): PromptDocument {
  const seenIds = new Set<string>();
  const atoms = document.atoms
    .map((atom, sourceOrder) => ({
      id: atom.id,
      insertAt: normalizePromptDocumentOffset(document.text, atom.insertAt, "backward"),
      sourceOrder,
    }))
    .filter((atom) => {
      if (!atom.id || seenIds.has(atom.id)) return false;
      seenIds.add(atom.id);
      return true;
    })
    .sort((left, right) => left.insertAt - right.insertAt || left.sourceOrder - right.sourceOrder)
    .map(({ id, insertAt }) => ({ id, insertAt }));

  return { text: document.text, atoms };
}

export function replacePromptDocumentRange(
  document: PromptDocument,
  selection: PromptDocumentSelection,
  replacementText: string,
): PromptDocumentEdit {
  const current = normalizePromptDocument(document);
  const range = normalizePromptDocumentSelection(current.text, selection);
  const text = `${current.text.slice(0, range.start)}${replacementText}${current.text.slice(range.end)}`;
  const replacementEnd = range.start + replacementText.length;
  const delta = replacementText.length - (range.end - range.start);
  const afterAtomIndex =
    range.afterAtomId === undefined
      ? -1
      : current.atoms.findIndex((atom) => atom.id === range.afterAtomId && atom.insertAt === range.start);
  const atoms = current.atoms.map((atom, atomIndex) => {
    if (atom.insertAt < range.start) return atom;
    if (
      range.start === range.end &&
      atom.insertAt === range.start &&
      afterAtomIndex >= 0 &&
      atomIndex <= afterAtomIndex
    ) {
      return atom;
    }
    if (atom.insertAt >= range.end) return { ...atom, insertAt: atom.insertAt + delta };
    return { ...atom, insertAt: replacementEnd };
  });

  return {
    document: normalizePromptDocument({ text, atoms }),
    caret: { insertAt: normalizePromptDocumentOffset(text, replacementEnd, "forward") },
  };
}

export function insertPromptDocumentAtoms(
  document: PromptDocument,
  selection: PromptDocumentSelection,
  atomIds: readonly string[],
): PromptDocumentEdit {
  if (atomIds.length === 0) return replacePromptDocumentRange(document, selection, "");

  const currentIds = new Set(document.atoms.map((atom) => atom.id));
  const incomingIds = new Set<string>();
  for (const id of atomIds) {
    if (!id || currentIds.has(id) || incomingIds.has(id)) {
      throw new Error(`Prompt document atom ID must be unique: ${id || "(empty)"}`);
    }
    incomingIds.add(id);
  }

  const replaced = replacePromptDocumentRange(document, selection, "");
  const insertAt = replaced.caret.insertAt;
  const incomingAtoms = atomIds.map(
    (id): PromptDocumentAtom => ({
      id,
      insertAt,
    }),
  );
  const atoms = [...replaced.document.atoms];
  const sameOffsetIndices = atoms.flatMap((atom, index) => (atom.insertAt === insertAt ? [index] : []));
  const selectedAfterIndex =
    selection.start === selection.end && selection.afterAtomId
      ? atoms.findIndex((atom) => atom.id === selection.afterAtomId && atom.insertAt === insertAt)
      : -1;
  const insertionIndex =
    selectedAfterIndex >= 0
      ? selectedAfterIndex + 1
      : selection.start === selection.end && sameOffsetIndices.length > 0
        ? (sameOffsetIndices[0] as number)
        : atoms.length;
  atoms.splice(insertionIndex, 0, ...incomingAtoms);
  const afterAtomId = atomIds.at(-1);

  return {
    document: normalizePromptDocument({ text: replaced.document.text, atoms }),
    caret: afterAtomId === undefined ? { insertAt } : { insertAt, afterAtomId },
  };
}

export function remapPromptDocumentText(
  document: PromptDocument,
  nextText: string,
  mapOffset: (insertAt: number) => number,
): PromptDocument {
  const current = normalizePromptDocument(document);
  return normalizePromptDocument({
    text: nextText,
    atoms: current.atoms.map((atom) => ({
      id: atom.id,
      insertAt: mapOffset(atom.insertAt),
    })),
  });
}

export function trimPromptDocument(document: PromptDocument): PromptDocument {
  const current = normalizePromptDocument(document);
  const text = current.text.trim();
  if (text === current.text) return current;

  const leadingLength = current.text.length - current.text.trimStart().length;
  const trailingStart = current.text.trimEnd().length;
  return remapPromptDocumentText(current, text, (insertAt) => {
    if (insertAt <= leadingLength) return 0;
    if (insertAt >= trailingStart) return text.length;
    return insertAt - leadingLength;
  });
}

export function consumePromptDocumentSkillSlashTokens(
  document: PromptDocument,
  availableSlugs: readonly string[],
): ConsumedPromptDocument {
  const current = normalizePromptDocument(document);
  const consumed = consumeSkillSlashTokens(current.text, availableSlugs);
  const nextDocument = remapPromptDocumentText(current, consumed.value, (insertAt) =>
    mapOffsetAfterSkillSlashConsumption(current.text, availableSlugs, consumed, insertAt),
  );

  return {
    document: nextDocument,
    slugs: consumed.slugs,
    placements: consumed.placements,
  };
}

export function joinPromptDocumentAtoms<TPayload, TUpload>(
  document: PromptDocument,
  payloadById: Readonly<Record<string, TPayload>>,
  uploadById: Readonly<Record<string, TUpload>>,
): PromptDocumentJoinResult<TPayload, TUpload> {
  const current = normalizePromptDocument(document);
  const missingPayloadIds: string[] = [];
  const missingUploadIds: string[] = [];

  for (const atom of current.atoms) {
    if (!Object.hasOwn(payloadById, atom.id)) missingPayloadIds.push(atom.id);
    if (!Object.hasOwn(uploadById, atom.id)) missingUploadIds.push(atom.id);
  }
  if (missingPayloadIds.length > 0 || missingUploadIds.length > 0) {
    return { ok: false, missingPayloadIds, missingUploadIds };
  }

  return {
    ok: true,
    atoms: current.atoms.map((atom) => ({
      ...atom,
      payload: payloadById[atom.id] as TPayload,
      upload: uploadById[atom.id] as TUpload,
    })),
  };
}

export function removePromptDocumentAtom<TPayload, TUpload>(
  state: PromptDocumentState<TPayload, TUpload>,
  atomId: string,
): PromptDocumentState<TPayload, TUpload> {
  const document = normalizePromptDocument(state.document);
  if (!document.atoms.some((atom) => atom.id === atomId)) {
    return {
      document,
      payloadById: { ...state.payloadById },
      uploadById: { ...state.uploadById },
    };
  }

  const payloadById = { ...state.payloadById };
  const uploadById = { ...state.uploadById };
  delete payloadById[atomId];
  delete uploadById[atomId];
  return {
    document: {
      text: document.text,
      atoms: document.atoms.filter((atom) => atom.id !== atomId),
    },
    payloadById,
    uploadById,
  };
}

export function snapshotPromptDocumentState<TPayload, TUpload>(
  state: PromptDocumentState<TPayload, TUpload>,
): PromptDocumentState<TPayload, TUpload> {
  return clonePromptDocumentState(state);
}

export function restorePromptDocumentState<TPayload, TUpload>(
  snapshot: PromptDocumentState<TPayload, TUpload>,
): PromptDocumentState<TPayload, TUpload> {
  return clonePromptDocumentState(snapshot);
}

export function serializePromptDocument(document: PromptDocument): PromptDocument {
  const current = normalizePromptDocument(document);
  return {
    text: current.text,
    atoms: current.atoms.map((atom) => ({ ...atom })),
  };
}

function clonePromptDocumentState<TPayload, TUpload>(
  state: PromptDocumentState<TPayload, TUpload>,
): PromptDocumentState<TPayload, TUpload> {
  return {
    document: serializePromptDocument(state.document),
    payloadById: { ...state.payloadById },
    uploadById: { ...state.uploadById },
  };
}

function normalizePromptDocumentSelection(text: string, selection: PromptDocumentSelection): PromptDocumentSelection {
  const rawStart = Math.min(selection.start, selection.end);
  const rawEnd = Math.max(selection.start, selection.end);
  if (rawStart === rawEnd) {
    const insertAt = normalizePromptDocumentOffset(text, rawStart, "forward");
    return selection.afterAtomId === undefined
      ? { start: insertAt, end: insertAt }
      : { start: insertAt, end: insertAt, afterAtomId: selection.afterAtomId };
  }
  return {
    start: normalizePromptDocumentOffset(text, rawStart, "backward"),
    end: normalizePromptDocumentOffset(text, rawEnd, "forward"),
  };
}

function normalizePromptDocumentOffset(text: string, value: number, direction: "backward" | "forward"): number {
  const integer = Number.isFinite(value) ? Math.trunc(value) : 0;
  const offset = Math.max(0, Math.min(integer, text.length));
  if (!splitsSurrogatePair(text, offset)) return offset;
  return direction === "forward" ? offset + 1 : offset - 1;
}

function splitsSurrogatePair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  const precedingCodeUnit = text.charCodeAt(offset - 1);
  const followingCodeUnit = text.charCodeAt(offset);
  return (
    precedingCodeUnit >= 0xd800 &&
    precedingCodeUnit <= 0xdbff &&
    followingCodeUnit >= 0xdc00 &&
    followingCodeUnit <= 0xdfff
  );
}

function mapOffsetAfterSkillSlashConsumption(
  sourceText: string,
  availableSlugs: readonly string[],
  consumed: ReturnType<typeof consumeSkillSlashTokens>,
  insertAt: number,
): number {
  const marker = uniquePromptDocumentMarker(sourceText);
  const markedText = `${sourceText.slice(0, insertAt)}${marker}${sourceText.slice(insertAt)}`;
  const markedConsumed = consumeSkillSlashTokens(markedText, availableSlugs);
  const markerIndex = markedConsumed.value.indexOf(marker);
  if (markerIndex >= 0 && sameStrings(markedConsumed.slugs, consumed.slugs)) return markerIndex;

  const consumedTokenOffset = mapOffsetInsideConsumedSkillToken(
    sourceText,
    availableSlugs,
    consumed.placements,
    insertAt,
  );
  if (consumedTokenOffset !== null) return consumedTokenOffset;

  // A marker inside or directly beside a slash token intentionally makes that
  // token unrecognizable. The shared text-edit mapper is the safe fallback.
  return adjustInsertionIndexForTextEdit(sourceText, consumed.value, insertAt);
}

function mapOffsetInsideConsumedSkillToken(
  sourceText: string,
  availableSlugs: readonly string[],
  placements: readonly ConsumedSkillPlacement[],
  insertAt: number,
): number | null {
  const available = new Set(availableSlugs);
  let placementIndex = 0;
  for (let cursor = 1; cursor <= sourceText.length; cursor += 1) {
    const nextCharacter = sourceText[cursor];
    if (nextCharacter !== undefined && nextCharacter.trim() !== "") continue;
    const token = findSkillSlashToken(sourceText, cursor);
    if (!token || !available.has(token.query)) continue;

    const placement = placements[placementIndex];
    placementIndex += 1;
    if (insertAt >= token.start && insertAt <= token.end) return placement?.insertAt ?? null;
  }
  return null;
}

function uniquePromptDocumentMarker(text: string): string {
  let marker = "\uE000";
  while (text.includes(marker)) marker += "\uE001";
  return marker;
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
