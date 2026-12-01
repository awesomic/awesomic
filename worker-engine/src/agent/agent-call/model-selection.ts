interface ModelAlias {
  model: string;
  phrases: readonly string[];
}

export interface NaturalAgentModelSelection {
  model: string;
  end: number;
}

interface ModelToken {
  value: string;
  end: number;
}

const MODEL_SELECTION_SCAN_LIMIT = 64;
const MODEL_SELECTION_GLUE = new Set(["is", "model", "use", "using", "with"]);

const MODEL_ALIASES: readonly ModelAlias[] = [
  {
    model: "gpt-6-astra",
    phrases: ["gpt 6 astra", "6 astra", "astra 6", "gpt 6"],
  },
  {
    model: "gpt-6.1-sol",
    phrases: [
      "gpt 6.1 sol",
      "6.1 sol",
      "sol 6.1",
      "gpt 6.1",
      "gpt 5.6 sol",
      "5.6 sol",
      "sol 5.6",
      "gpt 5.6",
      "gpt 5.5",
    ],
  },
  {
    model: "gpt-6.1-terra",
    phrases: ["gpt 6.1 terra", "6.1 terra", "terra 6.1", "gpt 5.6 terra", "5.6 terra", "terra 5.6"],
  },
  {
    // Codex Spark 5.3 is retired; GPT-6 Luna is its successor.
    model: "gpt-6-luna",
    phrases: [
      "gpt 6 luna",
      "6 luna",
      "luna 6",
      "gpt 5.6 luna",
      "5.6 luna",
      "luna 5.6",
      "codex spark 5.3",
      "gpt 5.3 codex",
      "5.3 spark",
      "spark 5.3",
      "codex 5.3",
    ],
  },
  {
    model: "claude-fable-5-2",
    phrases: ["claude fable 5.2", "fable 5.2", "claude fable 5.1", "fable 5.1", "claude fable 5", "fable 5"],
  },
  {
    model: "claude-opus-5-5",
    phrases: ["claude opus 5.5", "opus 5.5", "claude opus 5", "opus 5"],
  },
  {
    model: "claude-sonnet-5-5",
    phrases: ["claude sonnet 5.5", "claude sonnet 5 5", "sonnet 5.5", "claude sonnet 5", "sonnet 5"],
  },
  {
    model: "claude-haiku-5-5",
    phrases: ["claude haiku 5.5", "claude haiku 5 5", "haiku 5.5", "claude haiku 4.5", "claude haiku 4 5", "haiku 4.5"],
  },
] as const;

const GLUE_ONLY_MODEL_ALIASES: readonly ModelAlias[] = [
  { model: "gpt-6-astra", phrases: ["astra"] },
  { model: "gpt-6.1-sol", phrases: ["6.1", "5.6", "sol"] },
  { model: "gpt-6.1-terra", phrases: ["terra"] },
  { model: "gpt-6-luna", phrases: ["luna"] },
  { model: "gpt-6.1-sol", phrases: ["5.5"] },
  { model: "gpt-6-luna", phrases: ["spark"] },
  { model: "claude-fable-5-2", phrases: ["fable"] },
  { model: "claude-opus-5-5", phrases: ["opus"] },
  { model: "claude-sonnet-5-5", phrases: ["sonnet"] },
  { model: "claude-haiku-5-5", phrases: ["haiku"] },
] as const;

function tokenizeAliases(aliases: readonly ModelAlias[]) {
  return aliases.flatMap(({ model, phrases }) =>
    phrases.map((phrase) => ({ model, tokens: modelTokens(phrase, 0).map((token) => token.value) })),
  );
}

const TOKENIZED_ALIASES = tokenizeAliases(MODEL_ALIASES).sort(
  (left, right) => right.tokens.length - left.tokens.length,
);
const TOKENIZED_ALIASES_WITH_GLUE = [...TOKENIZED_ALIASES, ...tokenizeAliases(GLUE_ONLY_MODEL_ALIASES)].sort(
  (left, right) => right.tokens.length - left.tokens.length,
);

/**
 * Resolve a known model name immediately after an Agent Fusion provider tag.
 * Matching is bounded and exact after separator normalization: ordinary prompt
 * prose is never fuzzy-matched or scanned later in the request.
 */
export function resolveNaturalAgentModelSelection(text: string, start: number): NaturalAgentModelSelection | null {
  const boundary = naturalSelectionBoundary(text, start);
  const tokens = modelTokens(text.slice(start, boundary), start);
  let tokenIndex = 0;
  while (tokenIndex < tokens.length && MODEL_SELECTION_GLUE.has(tokens[tokenIndex]?.value ?? "")) {
    tokenIndex += 1;
  }

  const aliases = tokenIndex > 0 ? TOKENIZED_ALIASES_WITH_GLUE : TOKENIZED_ALIASES;
  for (const alias of aliases) {
    if (!tokensMatch(tokens, tokenIndex, alias.tokens)) continue;
    const lastToken = tokens[tokenIndex + alias.tokens.length - 1];
    if (!lastToken) continue;
    return { model: alias.model, end: lastToken.end };
  }
  return null;
}

function naturalSelectionBoundary(text: string, start: number): number {
  const scanEnd = Math.min(text.length, start + MODEL_SELECTION_SCAN_LIMIT);
  const candidate = text.slice(start, scanEnd);
  const nextTag = candidate.indexOf("@");
  const nextLine = candidate.search(/[\r\n]/);
  const offsets = [nextTag, nextLine].filter((offset) => offset >= 0);
  return offsets.length > 0 ? start + Math.min(...offsets) : scanEnd;
}

function modelTokens(text: string, offset: number): ModelToken[] {
  const tokens: ModelToken[] = [];
  for (const match of text.matchAll(/[a-z]+|\d+(?:[._]\d+)?/gi)) {
    const raw = match[0];
    tokens.push({
      value: /^\d/.test(raw) ? raw.replace("_", ".").toLowerCase() : raw.toLowerCase(),
      end: offset + (match.index ?? 0) + raw.length,
    });
  }
  return tokens;
}

function tokensMatch(tokens: readonly ModelToken[], start: number, alias: readonly string[]): boolean {
  if (start + alias.length > tokens.length) return false;
  return alias.every((value, index) => tokens[start + index]?.value === value);
}
