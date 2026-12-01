export type StrippedSourceComments = {
  code: string;
  inputLineCount: number;
  removedLineCount: number;
  removedCharacterCount: number;
};

type Quote = "'" | '"' | "`";

function lineCount(source: string): number {
  if (source.length === 0) return 0;
  return source.split(/\n/).length;
}

function stripWithScanner(
  source: string,
  nextComment: (source: string, index: number) => "line" | "block" | null,
  copyLiteral: (source: string, index: number) => number | null,
): StrippedSourceComments {
  const output: string[] = [];
  const removedLines = new Set<number>();
  let removedCharacterCount = 0;
  let line = 1;
  let index = 0;

  const pushOriginal = (char: string) => {
    output.push(char);
    if (char === "\n") line += 1;
  };
  const pushRemoved = (char: string) => {
    if (char === "\r" || char === "\n") {
      output.push(char);
      if (char === "\n") line += 1;
      return;
    }
    output.push(" ");
    removedLines.add(line);
    removedCharacterCount += 1;
  };

  while (index < source.length) {
    const literalEnd = copyLiteral(source, index);
    if (literalEnd !== null) {
      while (index < literalEnd) pushOriginal(source[index++] ?? "");
      continue;
    }

    const comment = nextComment(source, index);
    if (comment === "line") {
      while (index < source.length && source[index] !== "\n") pushRemoved(source[index++] ?? "");
      continue;
    }
    if (comment === "block") {
      pushRemoved(source[index++] ?? "");
      pushRemoved(source[index++] ?? "");
      while (index < source.length) {
        const char = source[index] ?? "";
        const next = source[index + 1] ?? "";
        pushRemoved(char);
        index += 1;
        if (char === "*" && next === "/") {
          pushRemoved(next);
          index += 1;
          break;
        }
      }
      continue;
    }

    pushOriginal(source[index++] ?? "");
  }

  return {
    code: output.join(""),
    inputLineCount: lineCount(source),
    removedLineCount: removedLines.size,
    removedCharacterCount,
  };
}

function copyQuotedLiteral(source: string, index: number, quote: Quote): number | null {
  if (source[index] !== quote) return null;
  let cursor = index + 1;
  while (cursor < source.length) {
    const char = source[cursor] ?? "";
    if (char === "\\") {
      cursor += 2;
      continue;
    }
    cursor += 1;
    if (char === quote) break;
  }
  return cursor;
}

function copySqlDollarQuote(source: string, index: number): number | null {
  const opener = source.slice(index).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/)?.[0];
  if (!opener) return null;
  const close = source.indexOf(opener, index + opener.length);
  return close >= 0 ? close + opener.length : source.length;
}

export function stripTypeScriptSourceComments(source: string): StrippedSourceComments {
  return stripWithScanner(
    source,
    (candidate, index) => {
      if (candidate[index] !== "/") return null;
      if (candidate[index + 1] === "/") return "line";
      if (candidate[index + 1] === "*") return "block";
      return null;
    },
    (candidate, index) => {
      const char = candidate[index];
      return char === "'" || char === '"' || char === "`" ? copyQuotedLiteral(candidate, index, char) : null;
    },
  );
}

export function stripSqlSourceComments(source: string): StrippedSourceComments {
  return stripWithScanner(
    source,
    (candidate, index) => {
      if (candidate[index] === "-" && candidate[index + 1] === "-") return "line";
      if (candidate[index] === "/" && candidate[index + 1] === "*") return "block";
      return null;
    },
    (candidate, index) => {
      const char = candidate[index];
      if (char === "'" || char === '"') return copyQuotedLiteral(candidate, index, char);
      return copySqlDollarQuote(candidate, index);
    },
  );
}
