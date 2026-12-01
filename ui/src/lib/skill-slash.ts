export interface SkillSlashToken {
  start: number;
  end: number;
  query: string;
}

export interface ConsumedSkillPlacement {
  slug: string;
  insertAt: number;
}

const SLASH_TOKEN_RE = /(^|\s)\/([a-z0-9-]*)$/i;
const INLINE_SKILL_RE = /(^|\s)\/([a-z0-9][a-z0-9-]*)(?=\s|$)/gi;

export function findSkillSlashToken(value: string, cursor: number): SkillSlashToken | null {
  const beforeCursor = value.slice(0, cursor);
  const match = beforeCursor.match(SLASH_TOKEN_RE);
  if (!match || match.index === undefined) return null;
  const prefix = match[1] ?? "";
  const query = match[2] ?? "";
  const start = match.index + prefix.length;
  return { start, end: cursor, query };
}

export function replaceSkillSlashToken(value: string, token: SkillSlashToken): { value: string; cursor: number } {
  const before = value.slice(0, token.start).replace(/\s+$/, "");
  const after = value.slice(token.end).replace(/^\s+/, "");
  const nextValue = [before, after].filter(Boolean).join(" ");
  return { value: nextValue, cursor: before.length + (before && after ? 1 : 0) };
}

export function consumeSkillSlashTokens(
  value: string,
  availableSlugs: readonly string[],
): { value: string; slugs: string[]; placements: ConsumedSkillPlacement[] } {
  const available = new Set(availableSlugs);
  const selected = new Set<string>();
  const placements: ConsumedSkillPlacement[] = [];
  let nextValue = "";
  let lastIndex = 0;

  for (const match of value.matchAll(INLINE_SKILL_RE)) {
    const matchStart = match.index ?? 0;
    const prefix = match[1] ?? "";
    const slug = match[2] ?? "";
    if (!available.has(slug)) continue;

    const tokenStart = matchStart + prefix.length;
    nextValue += value.slice(lastIndex, tokenStart);
    selected.add(slug);
    placements.push({ slug, insertAt: nextValue.length });
    lastIndex = matchStart + match[0].length;
  }

  nextValue += value.slice(lastIndex);
  const normalized = normalizeConsumedValueWithPlacements(nextValue, placements);
  return { value: normalized.value, slugs: [...selected], placements: normalized.placements };
}

export function adjustInsertionIndexForTextEdit(previous: string, next: string, index: number): number {
  const safeIndex = Math.max(0, Math.min(index, previous.length));
  if (previous === next) return safeIndex;

  let prefixLength = 0;
  while (
    prefixLength < previous.length &&
    prefixLength < next.length &&
    previous[prefixLength] === next[prefixLength]
  ) {
    prefixLength += 1;
  }

  let previousSuffix = previous.length;
  let nextSuffix = next.length;
  while (
    previousSuffix > prefixLength &&
    nextSuffix > prefixLength &&
    previous[previousSuffix - 1] === next[nextSuffix - 1]
  ) {
    previousSuffix -= 1;
    nextSuffix -= 1;
  }

  if (safeIndex < prefixLength) return safeIndex;
  if (safeIndex > previousSuffix) return clampIndex(safeIndex + (nextSuffix - previousSuffix), next.length);
  return clampIndex(prefixLength + (nextSuffix - prefixLength), next.length);
}

export function mapIndexAfterConsumingSkillSlashTokens(
  value: string,
  availableSlugs: readonly string[],
  index: number,
): number {
  const marker = "\uE000";
  const safeIndex = Math.max(0, Math.min(index, value.length));
  const marked = `${value.slice(0, safeIndex)}${marker}${value.slice(safeIndex)}`;
  const consumed = consumeSkillSlashTokens(marked, availableSlugs).value;
  const mapped = consumed.indexOf(marker);
  if (mapped === -1) return clampIndex(safeIndex, consumed.length);
  return mapped;
}

function normalizeConsumedValueWithPlacements(
  value: string,
  placements: readonly ConsumedSkillPlacement[],
): { value: string; placements: ConsumedSkillPlacement[] } {
  let normalized = "";
  let sourceIndex = 0;
  let placementIndex = 0;
  const nextPlacements: ConsumedSkillPlacement[] = [];

  const emitPlacementsAt = (index: number): void => {
    while (placementIndex < placements.length && placements[placementIndex]?.insertAt === index) {
      const placement = placements[placementIndex];
      if (placement) nextPlacements.push({ slug: placement.slug, insertAt: normalized.length });
      placementIndex += 1;
    }
  };

  while (sourceIndex < value.length) {
    emitPlacementsAt(sourceIndex);

    const char = value[sourceIndex] ?? "";
    if (!isWhitespace(char)) {
      normalized += char;
      sourceIndex += 1;
      continue;
    }

    let runEnd = sourceIndex;
    let newlineCount = 0;
    while (runEnd < value.length && isWhitespace(value[runEnd] ?? "")) {
      if (value[runEnd] === "\n") newlineCount += 1;
      runEnd += 1;
    }

    // Collapse a horizontal-only run to one space; keep a run that contains
    // newlines as those exact newlines so blank lines survive while adjacent
    // spaces/tabs are dropped. Leading whitespace emits nothing.
    if (normalized.length > 0) normalized += newlineCount > 0 ? "\n".repeat(newlineCount) : " ";

    for (sourceIndex += 1; sourceIndex < runEnd; sourceIndex += 1) emitPlacementsAt(sourceIndex);
  }

  while (placementIndex < placements.length) {
    const placement = placements[placementIndex];
    if (placement) nextPlacements.push({ slug: placement.slug, insertAt: normalized.length });
    placementIndex += 1;
  }

  const trimmed = normalized.replace(/\s+$/, "");
  if (trimmed.length !== normalized.length) {
    for (const placement of nextPlacements) {
      placement.insertAt = Math.min(placement.insertAt, trimmed.length);
    }
    normalized = trimmed;
  }

  return { value: normalized, placements: nextPlacements };
}

function isWhitespace(char: string): boolean {
  return /\s/.test(char);
}

function clampIndex(index: number, max: number): number {
  return Math.max(0, Math.min(index, max));
}
