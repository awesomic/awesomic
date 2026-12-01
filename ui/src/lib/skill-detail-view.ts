export interface SkillFileTreeFile {
  type: "file";
  name: string;
  path: string;
}

export interface SkillFileTreeFolder {
  type: "folder";
  name: string;
  children: SkillFileTreeNode[];
}

export type SkillFileTreeNode = SkillFileTreeFile | SkillFileTreeFolder;

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;

export function stripFrontmatter(raw: string): string {
  const match = FRONTMATTER_RE.exec(raw);
  return match ? raw.slice(match[0].length) : raw;
}

export function extractFrontmatter(raw: string): string {
  const match = FRONTMATTER_RE.exec(raw);
  return match ? match[0] : "";
}

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;

function serializeInline(node: Node): string {
  if (node.nodeType === TEXT_NODE) return node.textContent ?? "";
  if (node.nodeType !== ELEMENT_NODE) return "";
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();
  if (tag === "br") return "\n";
  if (tag === "code") return `\`${el.textContent ?? ""}\``;
  const inner = childrenInline(el);
  switch (tag) {
    case "strong":
    case "b":
      return `**${inner}**`;
    case "em":
    case "i":
      return `*${inner}*`;
    case "a": {
      const href = el.getAttribute("href") ?? "";
      return href ? `[${inner}](${href})` : inner;
    }
    default:
      return inner;
  }
}

function childrenInline(el: HTMLElement): string {
  let out = "";
  el.childNodes.forEach((child) => {
    out += serializeInline(child);
  });
  return out;
}

function serializeList(el: HTMLElement, ordered: boolean): string {
  const items: string[] = [];
  let counter = Number(el.getAttribute("start") ?? "1") || 1;
  el.querySelectorAll(":scope > li").forEach((li) => {
    const valueAttr = li.getAttribute("value");
    if (ordered) {
      const num = valueAttr ? Number(valueAttr) : counter;
      items.push(`${num}. ${childrenInline(li as HTMLElement).trim()}`);
      counter = num + 1;
    } else {
      items.push(`- ${childrenInline(li as HTMLElement).trim()}`);
    }
  });
  return items.join("\n");
}

function serializeTable(el: HTMLElement): string {
  const rows: string[][] = [];
  el.querySelectorAll("tr").forEach((tr) => {
    const cells: string[] = [];
    tr.querySelectorAll("th,td").forEach((cell) => {
      cells.push(childrenInline(cell as HTMLElement).trim());
    });
    if (cells.length > 0) rows.push(cells);
  });
  if (rows.length === 0) return "";
  const header = rows[0] ?? [];
  const format = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const separator = header.map(() => "---");
  return [format(header), format(separator), ...rows.slice(1).map(format)].join("\n");
}

function serializeBlock(node: Node): string | null {
  if (node.nodeType === TEXT_NODE) {
    const text = (node.textContent ?? "").trim();
    return text || null;
  }
  if (node.nodeType !== ELEMENT_NODE) return null;
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();
  switch (tag) {
    case "h1":
      return `# ${childrenInline(el).trim()}`;
    case "h2":
      return `## ${childrenInline(el).trim()}`;
    case "h3":
      return `### ${childrenInline(el).trim()}`;
    case "p":
      return childrenInline(el).trim() || null;
    case "ul":
      return serializeList(el, false);
    case "ol":
      return serializeList(el, true);
    case "pre": {
      const code = el.querySelector("code");
      const langClass = code?.getAttribute("class") ?? "";
      const lang = /language-([\w-]+)/.exec(langClass)?.[1] ?? "";
      const body = (code?.textContent ?? el.textContent ?? "").replace(/\n$/, "");
      return `\`\`\`${lang}\n${body}\n\`\`\``;
    }
    case "hr":
      return "---";
    case "table":
      return serializeTable(el);
    case "blockquote":
      return childrenInline(el)
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
    case "div":
    case "section": {
      const parts: string[] = [];
      el.childNodes.forEach((child) => {
        const md = serializeBlock(child);
        if (md) parts.push(md);
      });
      return parts.join("\n\n") || null;
    }
    default: {
      const text = childrenInline(el).trim();
      return text || null;
    }
  }
}

export function htmlToMarkdown(root: HTMLElement): string {
  const blocks: string[] = [];
  root.childNodes.forEach((node) => {
    const md = serializeBlock(node);
    if (md && md.trim() !== "") blocks.push(md);
  });
  const joined = blocks
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return joined ? `${joined}\n` : "";
}

interface MutableDir {
  folders: Map<string, MutableDir>;
  files: SkillFileTreeFile[];
}

function emptyDir(): MutableDir {
  return { folders: new Map(), files: [] };
}

function dirToNodes(dir: MutableDir): SkillFileTreeNode[] {
  const folders: SkillFileTreeNode[] = [...dir.folders.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, child]) => ({ type: "folder", name, children: dirToNodes(child) }));
  const files = [...dir.files].sort((a, b) => a.name.localeCompare(b.name));
  return [...folders, ...files];
}

export function groupSkillFilesToTree(files: readonly { path: string }[]): SkillFileTreeNode[] {
  const root = emptyDir();
  for (const file of files) {
    const parts = file.path.split("/").filter(Boolean);
    if (parts.length === 0) continue;
    let cursor = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const segment = parts[i] as string;
      let next = cursor.folders.get(segment);
      if (!next) {
        next = emptyDir();
        cursor.folders.set(segment, next);
      }
      cursor = next;
    }
    const name = parts[parts.length - 1] as string;
    cursor.files.push({ type: "file", name, path: file.path });
  }
  return dirToNodes(root);
}
