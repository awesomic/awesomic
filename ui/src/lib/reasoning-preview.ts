export interface ReasoningPreview {
  text: string;
  truncated: boolean;
  redacted: boolean;
  omitted: {
    chars: number;
    lines: number;
  };
}

export type ReasoningNarrationInput =
  | { kind: "fragment"; text: string }
  | { kind: "transport_batch_boundary" }
  | { kind: "activity_boundary" };

export const REASONING_PREVIEW_MAX_CHARS = 8_192;
export const REASONING_PREVIEW_MAX_LINES = 120;
export const REASONING_PREVIEW_BATCH_MAX_INPUTS = 4;
export const REASONING_PREVIEW_BATCH_MAX_CHARS = 128;
export const REASONING_PREVIEW_RAW_RETENTION_CHARS = 65_536;
const REASONING_PREVIEW_TRUNCATION_MARKER = "… [truncated]";
const REASONING_BEARER_VALUE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const REASONING_PEM_VALUE =
  /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----[\s\S]*?(?:-----END [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----|$)/g;
const REASONING_SECRET_ASSIGNMENT =
  /((?:^|[^A-Za-z0-9])["']?(?:[A-Za-z0-9]+[_-])*(?:api[_-]?keys?|access[_-]?tokens?|auth[_-]?tokens?|authorization|client[_-]?secrets?|passwords?|passwds?|private[_-]?keys?|refresh[_-]?tokens?|secret(?:s|[_-]?access[_-]?keys?)?|tokens?)["']?\s*[:=]\s*)(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|((?!\[REDACTED\b)[^\s,;}\]]+))/gi;

/**
 * The trust boundary for provider-authored narration. Call this before
 * Markdown parsing or DOM work; CSS clamping is intentionally not a security
 * or performance boundary.
 */
export function projectReasoningPreview(value: string): ReasoningPreview {
  const sourceOmittedChars = Math.max(0, value.length - REASONING_PREVIEW_RAW_RETENTION_CHARS);
  const source = value.slice(0, REASONING_PREVIEW_RAW_RETENTION_CHARS);
  const withoutControls = stripInvalidReasoningControls(source);
  let text = withoutControls.text.replace(/\r\n?|\n/g, "\n");
  let redacted = false;

  const beforeRedaction = text;
  text = text
    .replace(REASONING_PEM_VALUE, "[REDACTED PEM]")
    .replace(REASONING_BEARER_VALUE, "[REDACTED BEARER TOKEN]")
    .replace(
      REASONING_SECRET_ASSIGNMENT,
      (_match, prefix: string, doubleQuoted: string | undefined, singleQuoted: string | undefined) => {
        const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : "";
        return `${prefix}${quote}[REDACTED]${quote}`;
      },
    );
  redacted = text !== beforeRedaction;
  const allLines = text.split("\n");
  const omittedLines = Math.max(0, allLines.length - REASONING_PREVIEW_MAX_LINES);
  let bounded = omittedLines > 0 ? allLines.slice(0, REASONING_PREVIEW_MAX_LINES).join("\n") : text;
  const lineClampOmittedChars = Math.max(0, text.length - bounded.length);
  const needsCharacterClamp =
    bounded.length > REASONING_PREVIEW_MAX_CHARS || sourceOmittedChars > 0 || omittedLines > 0;
  let characterClampOmitted = 0;

  if (needsCharacterClamp) {
    const markerReserve = REASONING_PREVIEW_TRUNCATION_MARKER.length + 1;
    const keepChars = Math.max(0, REASONING_PREVIEW_MAX_CHARS - markerReserve);
    if (bounded.length > keepChars) {
      characterClampOmitted = bounded.length - keepChars;
      bounded = bounded.slice(0, keepChars).trimEnd();
    }
    // Keep the marker on the current final line so the hard line budget cannot
    // grow by one merely because truncation happened at the character budget.
    bounded = `${bounded}${bounded.length > 0 ? " " : ""}${REASONING_PREVIEW_TRUNCATION_MARKER}`;
  }

  return {
    text: bounded,
    truncated: needsCharacterClamp || withoutControls.removed > 0,
    redacted,
    omitted: {
      chars: sourceOmittedChars + withoutControls.removed + lineClampOmittedChars + characterClampOmitted,
      lines: omittedLines,
    },
  };
}

/**
 * Select the latest human-legible narration block from lossless transport
 * fragments. Fragments may be append-only deltas or cumulative legacy
 * snapshots. A non-thinking activity boundary commits a meaningful trailing
 * phrase; punctuation-only and duplicate candidates never replace the visible
 * narration.
 */
export function selectSemanticReasoningPreview(inputs: readonly ReasoningNarrationInput[]): ReasoningPreview | null {
  let pending = "";
  let pendingOmittedChars = 0;
  let assembledTransport = "";
  let pendingBatchCount = 0;
  let visible: ReasoningPreview | null = null;

  const appendPendingFragment = (fragment: string, start = 0) => {
    const additionLength = Math.max(0, fragment.length - start);
    if (additionLength === 0) return;
    if (additionLength > REASONING_PREVIEW_RAW_RETENTION_CHARS) {
      pendingOmittedChars += pending.length + additionLength;
      pending = "";
      return;
    }
    if (pending.length + additionLength > REASONING_PREVIEW_RAW_RETENTION_CHARS) {
      // Restart at a fragment boundary instead of cutting through a possible
      // secret assignment whose key lives in the discarded prefix.
      pendingOmittedChars += pending.length;
      pending = fragment.slice(start);
      return;
    }
    pending += fragment.slice(start);
  };

  const commitPending = () => {
    const candidate = pending.trim();
    const omittedBeforeCandidate = pendingOmittedChars;
    pending = "";
    pendingOmittedChars = 0;
    pendingBatchCount = 0;
    if (!isMeaningfulReasoning(candidate)) return;
    const projected = addReasoningSourceOmission(projectReasoningPreview(candidate), omittedBeforeCandidate);
    if (!isMeaningfulReasoning(projected.text) || projected.text === visible?.text) return;
    visible = projected;
  };

  for (const input of inputs) {
    if (input.kind === "activity_boundary") {
      commitPending();
      continue;
    }
    if (input.kind === "transport_batch_boundary") {
      pendingBatchCount += 1;
      if (isHumanLegibleTransportBatch(pending, pendingBatchCount)) commitPending();
      continue;
    }

    const fragment = input.text;
    if (fragment.length === 0) continue;
    if (fragment === assembledTransport || assembledTransport.startsWith(fragment)) {
      // Exact or shorter-prefix reconnect replay contributes no new text.
      continue;
    } else if (assembledTransport.length > 0 && fragment.startsWith(assembledTransport)) {
      // Cumulative snapshots can span already-committed semantic blocks. Keep
      // the bounded transport tail separately from the pending visible block
      // so a later snapshot contributes only its new suffix.
      appendPendingFragment(fragment, assembledTransport.length);
      assembledTransport = appendBoundedReasoningTail("", fragment);
    } else if (assembledTransport.length > 0 && assembledTransport.endsWith(fragment)) {
      // Reconnect replay can repeat the latest transport suffix.
      continue;
    } else {
      appendPendingFragment(fragment);
      assembledTransport = appendBoundedReasoningTail(assembledTransport, fragment);
    }

    if (endsAtSemanticReasoningBoundary(pending)) commitPending();
  }

  return visible;
}

function appendBoundedReasoningTail(current: string, addition: string): string {
  if (addition.length >= REASONING_PREVIEW_RAW_RETENTION_CHARS) {
    return addition.slice(-REASONING_PREVIEW_RAW_RETENTION_CHARS);
  }
  const currentBudget = REASONING_PREVIEW_RAW_RETENTION_CHARS - addition.length;
  const retainedCurrent =
    currentBudget === 0 ? "" : current.length > currentBudget ? current.slice(-currentBudget) : current;
  return retainedCurrent + addition;
}

function addReasoningSourceOmission(preview: ReasoningPreview, omittedChars: number): ReasoningPreview {
  if (omittedChars === 0) return preview;
  const prefix = `${REASONING_PREVIEW_TRUNCATION_MARKER}\n`;
  const availableChars = Math.max(0, REASONING_PREVIEW_MAX_CHARS - prefix.length);
  const additionallyOmitted = Math.max(0, preview.text.length - availableChars);
  return {
    ...preview,
    text: prefix + preview.text.slice(-availableChars),
    truncated: true,
    omitted: {
      ...preview.omitted,
      chars: preview.omitted.chars + omittedChars + additionallyOmitted,
    },
  };
}

function isHumanLegibleTransportBatch(value: string, batchCount: number): boolean {
  const candidate = value.trim();
  const words = candidate.match(/\p{L}[\p{L}\p{N}'’-]*/gu) ?? [];
  if (!words.some((word) => word.length >= 3)) return false;
  if (words.length >= 4) return true;
  return (
    words.length >= 2 &&
    (batchCount >= REASONING_PREVIEW_BATCH_MAX_INPUTS || candidate.length >= REASONING_PREVIEW_BATCH_MAX_CHARS)
  );
}

function endsAtSemanticReasoningBoundary(value: string): boolean {
  const trimmed = value.trimEnd();
  if (trimmed.length === 0) return false;
  return /(?:[.!?…](?:["')\]]*)|\n\s*\n)$/u.test(trimmed);
}

function isMeaningfulReasoning(value: string): boolean {
  return /[\p{L}\p{N}]/u.test(value);
}

function stripInvalidReasoningControls(value: string): { text: string; removed: number } {
  const kept: string[] = [];
  let removed = 0;
  for (const character of value) {
    const code = character.charCodeAt(0);
    const unsafeControl =
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      (code >= 127 && code <= 159);
    const unsafeBidiFormat =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x206f);
    if (unsafeControl || unsafeBidiFormat) {
      removed += 1;
    } else {
      kept.push(character);
    }
  }
  return { text: kept.join(""), removed };
}
