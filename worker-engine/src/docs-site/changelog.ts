export const DOCS_CHANGELOG_MAX_BYTES = 64 * 1024;

export type DocsChangelog = {
  title: "Studio Docs changelog";
  entries: Array<{ date: string; items: string[] }>;
};

export class DocsChangelogValidationError extends Error {
  constructor() {
    super("DOCS_CHANGELOG_INVALID");
    this.name = "DocsChangelogValidationError";
  }
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const UNSAFE_PATTERN = /[<>\r\u202A-\u202E\u2066-\u2069\uFFFD]/u;

function fail(): never {
  throw new DocsChangelogValidationError();
}

export function parseDocsChangelog(source: string): DocsChangelog {
  if (
    Buffer.byteLength(source, "utf8") > DOCS_CHANGELOG_MAX_BYTES ||
    !source.startsWith("# Studio Docs changelog\n\n") ||
    !source.endsWith("\n") ||
    UNSAFE_PATTERN.test(source)
  ) {
    fail();
  }
  const blocks = source.trimEnd().split("\n\n");
  if (blocks.shift() !== "# Studio Docs changelog" || blocks.length === 0 || blocks.length % 2 !== 0) fail();

  const seen = new Set<string>();
  const entries: DocsChangelog["entries"] = [];
  for (let index = 0; index < blocks.length; index += 2) {
    const heading = blocks[index];
    const body = blocks[index + 1];
    if (!heading?.startsWith("## ") || !body) fail();
    const date = heading.slice(3);
    const timestamp = Date.parse(`${date}T00:00:00.000Z`);
    if (
      !DATE_PATTERN.test(date) ||
      !Number.isFinite(timestamp) ||
      new Date(timestamp).toISOString().slice(0, 10) !== date
    ) {
      fail();
    }
    if (seen.has(date)) fail();
    seen.add(date);
    const items = body.split("\n").map((line) => {
      if (!line.startsWith("- ") || line.length <= 2 || line.length > 240) fail();
      return line.slice(2);
    });
    if (items.length === 0) fail();
    entries.push({ date, items });
  }
  for (let index = 1; index < entries.length; index += 1) {
    if ((entries[index - 1]?.date ?? "") <= (entries[index]?.date ?? "")) fail();
  }
  return { title: "Studio Docs changelog", entries };
}
