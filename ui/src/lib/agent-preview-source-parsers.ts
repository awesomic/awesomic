import { AgentPreviewAssetUnavailableError } from "./agent-preview-resource-policy";

export interface ModuleSpecifierRange {
  start: number;
  end: number;
  value: string;
}

export function collectJavaScriptModuleSpecifiers(source: string): ModuleSpecifierRange[] {
  const result: ModuleSpecifierRange[] = [];
  for (let index = 0; index < source.length; ) {
    if (source.startsWith("//", index)) {
      const end = source.indexOf("\n", index + 2);
      index = end < 0 ? source.length : end + 1;
      continue;
    }
    if (source.startsWith("/*", index)) {
      const end = source.indexOf("*/", index + 2);
      index = end < 0 ? source.length : end + 2;
      continue;
    }
    if (source[index] === "/" && isJavaScriptRegexLiteralStart(source, index)) {
      index = skipJavaScriptRegexLiteral(source, index);
      continue;
    }
    const char = source[index];
    if (char === "'" || char === '"' || char === "`") {
      index = skipJavaScriptString(source, index, source.length);
      continue;
    }
    if (!isJavaScriptIdentifierStart(char)) {
      index += 1;
      continue;
    }
    const tokenStart = index++;
    while (index < source.length && isJavaScriptIdentifierPart(source[index])) index += 1;
    const token = source.slice(tokenStart, index);
    if ((token !== "import" && token !== "export") || previousSignificantCharacter(source, tokenStart) === ".")
      continue;
    if (token === "import") {
      const next = skipJavaScriptTrivia(source, index);
      if (source[next] === "(") {
        const argument = skipJavaScriptTrivia(source, next + 1);
        if (source[argument] !== "'" && source[argument] !== '"')
          throw new AgentPreviewAssetUnavailableError("unsupported_dependency");
      }
    }
    const found = findModuleSpecifierAfterKeyword(source, index, token === "import");
    if (found) result.push(found);
  }
  return result;
}

function findModuleSpecifierAfterKeyword(
  source: string,
  start: number,
  allowDirect: boolean,
): ModuleSpecifierRange | null {
  let index = skipJavaScriptTrivia(source, start);
  if (allowDirect && source[index] === "(") index = skipJavaScriptTrivia(source, index + 1);
  if (allowDirect && (source[index] === "'" || source[index] === '"')) return readModuleString(source, index);
  while (index < source.length && source[index] !== ";") {
    if (source.startsWith("//", index) || source.startsWith("/*", index)) {
      index = skipJavaScriptTrivia(source, index);
      continue;
    }
    if (source[index] === "/" && isJavaScriptRegexLiteralStart(source, index)) {
      index = skipJavaScriptRegexLiteral(source, index);
      continue;
    }
    if (source[index] === "'" || source[index] === '"') {
      index = skipJavaScriptString(source, index, source.length);
      continue;
    }
    if (
      source.startsWith("from", index) &&
      !isJavaScriptIdentifierPart(source[index - 1]) &&
      !isJavaScriptIdentifierPart(source[index + 4])
    ) {
      const quote = skipJavaScriptTrivia(source, index + 4);
      if (source[quote] === "'" || source[quote] === '"') return readModuleString(source, quote);
      return null;
    }
    index += 1;
  }
  return null;
}

function isJavaScriptRegexLiteralStart(source: string, start: number): boolean {
  const previous = previousSignificantCharacter(source, start);
  if (!previous || /[=(:,!&|?;{}[\]<>+\-*%^~]/.test(previous)) return true;
  let end = start - 1;
  while (end >= 0 && /\s/.test(source[end] ?? "")) end -= 1;
  let begin = end;
  while (begin >= 0 && isJavaScriptIdentifierPart(source[begin])) begin -= 1;
  const keyword = source.slice(begin + 1, end + 1);
  return /^(?:await|case|delete|in|instanceof|new|of|return|throw|typeof|void|yield)$/.test(keyword);
}

function skipJavaScriptRegexLiteral(source: string, start: number): number {
  let index = start + 1;
  let inCharacterClass = false;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "[") inCharacterClass = true;
    else if (char === "]") inCharacterClass = false;
    else if (char === "/" && !inCharacterClass) {
      index += 1;
      while (/[a-z]/i.test(source[index] ?? "")) index += 1;
      return index;
    } else if (char === "\n" || char === "\r") return start + 1;
    index += 1;
  }
  return start + 1;
}

function readModuleString(source: string, quoteAt: number): ModuleSpecifierRange | null {
  const end = skipJavaScriptString(source, quoteAt, source.length);
  if (end <= quoteAt + 1 || source[end - 1] !== source[quoteAt]) return null;
  const value = source.slice(quoteAt + 1, end - 1);
  if (value.includes("\\")) throw new AgentPreviewAssetUnavailableError("unsupported_dependency");
  return { start: quoteAt + 1, end: end - 1, value };
}

function skipJavaScriptTrivia(source: string, start: number): number {
  let index = start;
  while (index < source.length) {
    if (/\s/.test(source[index] ?? "")) index += 1;
    else if (source.startsWith("//", index)) {
      const end = source.indexOf("\n", index + 2);
      index = end < 0 ? source.length : end + 1;
    } else if (source.startsWith("/*", index)) {
      const end = source.indexOf("*/", index + 2);
      index = end < 0 ? source.length : end + 2;
    } else break;
  }
  return index;
}

function previousSignificantCharacter(source: string, start: number): string {
  let index = start - 1;
  while (index >= 0 && /\s/.test(source[index] ?? "")) index -= 1;
  return source[index] ?? "";
}

export interface CssReference {
  kind: "url" | "import";
  start: number;
  end: number;
  value: string;
}

export function scanCssReferences(css: string): CssReference[] {
  const result: CssReference[] = [];
  for (let index = 0; index < css.length; ) {
    if (css.startsWith("/*", index)) {
      const end = css.indexOf("*/", index + 2);
      index = end < 0 ? css.length : end + 2;
      continue;
    }
    const char = css[index];
    if (char === "'" || char === '"') {
      index = skipCssString(css, index);
      continue;
    }
    if (css[index] === "@") {
      const identifier = readCssIdentifier(css, index + 1);
      if (identifier?.value.toLowerCase() === "import") {
        const parsed = parseCssImport(css, index, identifier.end);
        if (parsed) {
          result.push(parsed);
          index = parsed.end;
          continue;
        }
      }
    }
    const identifier = readCssIdentifier(css, index);
    if (identifier?.value.toLowerCase() === "url" && isCssBoundary(css[index - 1])) {
      const parsed = parseCssUrl(css, index, identifier.end);
      if (parsed) {
        result.push(parsed);
        index = parsed.end;
        continue;
      }
    }
    index += 1;
  }
  return result;
}

export function collectCssFontUrlReferences(css: string): string[] {
  return scanCssReferences(css)
    .filter((reference) => reference.kind === "url" && /\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)/i.test(reference.value))
    .map((reference) => reference.value);
}

export function replaceCssUrlReferences(css: string, replacements: Map<string, string>): string {
  const refs = scanCssReferences(css).filter((reference) => reference.kind === "url");
  let cursor = 0;
  let result = "";
  for (const ref of refs) {
    result += css.slice(cursor, ref.start);
    result += replacements.has(ref.value) ? `url("${replacements.get(ref.value)}")` : css.slice(ref.start, ref.end);
    cursor = ref.end;
  }
  return result + css.slice(cursor);
}

function isCssBoundary(char: string | undefined): boolean {
  return !char || !/[a-z0-9_-]/i.test(char);
}

function skipCssString(value: string, start: number): number {
  const quote = value[start];
  let index = start + 1;
  while (index < value.length) {
    if (value[index] === "\\") index += 2;
    else if (value[index++] === quote) break;
  }
  return index;
}

function parseCssUrl(css: string, start: number, identifierEnd: number): CssReference | null {
  let index = identifierEnd;
  while (/\s/.test(css[index] ?? "")) index += 1;
  if (css[index] !== "(") return null;
  const close = findClosingParen(css, index);
  if (close < 0) return null;
  return { kind: "url", start, end: close + 1, value: unquoteCss(css.slice(index + 1, close).trim()) };
}

function parseCssImport(css: string, start: number, identifierEnd: number): CssReference | null {
  let index = identifierEnd;
  while (/\s/.test(css[index] ?? "")) index += 1;
  const identifier = readCssIdentifier(css, index);
  const url = identifier?.value.toLowerCase() === "url" ? parseCssUrl(css, index, identifier.end) : null;
  if (url) {
    const end = css.indexOf(";", url.end);
    return { kind: "import", start, end: end < 0 ? url.end : end + 1, value: url.value };
  }
  if (css[index] === "'" || css[index] === '"') {
    const endQuote = skipCssString(css, index);
    const semi = css.indexOf(";", endQuote);
    return {
      kind: "import",
      start,
      end: semi < 0 ? endQuote : semi + 1,
      value: unquoteCss(css.slice(index, endQuote)),
    };
  }
  return null;
}

function findClosingParen(value: string, open: number): number {
  let quote = "";
  for (let index = open + 1, depth = 1; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = "";
    } else if (char === "'" || char === '"') quote = char;
    else if (char === "(") depth += 1;
    else if (char === ")" && --depth === 0) return index;
  }
  return -1;
}

function unquoteCss(value: string): string {
  const unquoted =
    (value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))
      ? value.slice(1, -1)
      : value;
  return decodeCssEscapes(unquoted);
}

function readCssIdentifier(value: string, start: number): { value: string; end: number } | null {
  let index = start;
  let decoded = "";
  while (index < value.length) {
    const char = value[index] ?? "";
    if (/[a-z0-9_-]/i.test(char)) {
      decoded += char;
      index += 1;
      continue;
    }
    if (char !== "\\") break;
    const decodedEscape = readCssEscape(value, index);
    if (!decodedEscape) break;
    decoded += decodedEscape.value;
    index = decodedEscape.end;
  }
  return decoded ? { value: decoded, end: index } : null;
}

function readCssEscape(value: string, start: number): { value: string; end: number } | null {
  if (value[start] !== "\\") return null;
  let index = start + 1;
  const hexStart = index;
  while (index < value.length && index - hexStart < 6 && /[0-9a-f]/i.test(value[index] ?? "")) index += 1;
  if (index > hexStart) {
    const codePoint = Number.parseInt(value.slice(hexStart, index), 16);
    if (/\s/.test(value[index] ?? "")) index += 1;
    return { value: String.fromCodePoint(codePoint || 0xfffd), end: index };
  }
  if (index >= value.length) return { value: "", end: index };
  return { value: value[index++] ?? "", end: index };
}

function decodeCssEscapes(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; ) {
    if (value[index] !== "\\") {
      result += value[index++] ?? "";
      continue;
    }
    const decodedEscape = readCssEscape(value, index);
    if (!decodedEscape) break;
    result += decodedEscape.value;
    index = decodedEscape.end;
  }
  return result;
}

export function containsJavaScriptModuleLoadSyntax(source: string): boolean {
  const scan = (start: number, end: number): boolean => {
    for (let index = start; index < end; ) {
      if (source.startsWith("//", index)) {
        const next = source.indexOf("\n", index + 2);
        index = next < 0 || next >= end ? end : next + 1;
        continue;
      }
      if (source.startsWith("/*", index)) {
        const next = source.indexOf("*/", index + 2);
        index = next < 0 || next >= end ? end : next + 2;
        continue;
      }
      const quote = source[index];
      if (quote === "'" || quote === '"') {
        index = skipJavaScriptString(source, index, end);
        continue;
      }
      if (quote === "`") {
        const templateEnd = source.indexOf("`", index + 1);
        const rawTemplate = source.slice(index + 1, templateEnd < 0 || templateEnd > end ? end : templateEnd);
        // Same test as /\$\{[\s\S]*\b(?:import|export)\b/, without its backtracking
        // from every `${`: a large data template must not freeze the tab.
        const interpolation = rawTemplate.indexOf("${");
        if (interpolation >= 0 && /\b(?:import|export)\b/.test(rawTemplate.slice(interpolation))) return true;
        index += 1;
        while (index < end) {
          if (source[index] === "\\") index += 2;
          else if (source[index] === "`") {
            index += 1;
            break;
          } else if (source[index] === "$" && source[index + 1] === "{") {
            const close = findJavaScriptTemplateExpressionEnd(source, index + 2, end);
            if (close < 0 || scan(index + 2, close)) return true;
            index = close + 1;
          } else index += 1;
        }
        continue;
      }
      if (isJavaScriptIdentifierStart(quote)) {
        const tokenStart = index;
        index += 1;
        while (index < end && isJavaScriptIdentifierPart(source[index])) index += 1;
        const token = source.slice(tokenStart, index);
        if ((token === "import" || token === "export") && previousSignificantCharacter(source, tokenStart) !== ".")
          return true;
        continue;
      }
      index += 1;
    }
    return false;
  };
  return scan(0, source.length);
}

function skipJavaScriptString(source: string, start: number, end: number): number {
  const quote = source[start];
  let index = start + 1;
  while (index < end) {
    if (source[index] === "\\") index += 2;
    else if (source[index++] === quote) break;
  }
  return index;
}

function findJavaScriptTemplateExpressionEnd(source: string, start: number, end: number): number {
  let depth = 1;
  for (let index = start; index < end; index += 1) {
    if (source[index] === "\\") index += 1;
    else if (source[index] === "{") depth += 1;
    else if (source[index] === "}" && --depth === 0) return index;
  }
  return -1;
}

function isJavaScriptIdentifierStart(value: string | undefined): boolean {
  return Boolean(value && /[A-Za-z_$]/.test(value));
}

function isJavaScriptIdentifierPart(value: string | undefined): boolean {
  return Boolean(value && /[A-Za-z0-9_$]/.test(value));
}
