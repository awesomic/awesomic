import { createElement, type ReactNode } from "react";
import bash from "refractor/bash";
import { refractor } from "refractor/core";
import json from "refractor/json";
import markup from "refractor/markup";
import type { ToolPayloadPreview } from "./tool-payload-preview";

refractor.register(json);
refractor.register(markup);
refractor.register(bash);

export const TOOL_PAYLOAD_MAX_AST_NODES = 4_096;

type Tokenize = (text: string, language: string) => unknown;

export interface ToolPayloadHighlight {
  highlighted: boolean;
  content: ReactNode;
}

const TOKEN_CLASS_TO_STYLE: Record<string, string> = {
  comment: "text-muted-foreground",
  prolog: "text-muted-foreground",
  doctype: "text-muted-foreground",
  cdata: "text-muted-foreground",
  punctuation: "text-foreground/70",
  property: "text-primary",
  tag: "text-primary",
  boolean: "text-warning",
  number: "text-warning",
  constant: "text-warning",
  symbol: "text-warning",
  deleted: "text-destructive",
  selector: "text-primary",
  "attr-name": "text-primary",
  "attr-equals": "text-foreground/70",
  string: "text-success",
  char: "text-success",
  builtin: "text-primary",
  inserted: "text-success",
  operator: "text-foreground/70",
  entity: "text-warning",
  url: "text-primary",
  variable: "text-warning",
  atrule: "text-primary",
  "attr-value": "text-success",
  function: "text-primary",
  "class-name": "text-primary",
  namespace: "text-primary",
  name: "text-primary",
  "doctype-tag": "text-primary",
  "internal-subset": "text-muted-foreground",
  "special-attr": "text-primary",
  shebang: "text-muted-foreground",
  "assign-left": "text-warning",
  environment: "text-warning",
  parameter: "text-warning",
  command: "text-primary",
  "literal-property": "text-primary",
  keyword: "text-primary",
  regex: "text-warning",
  important: "text-warning",
  bold: "font-semibold",
  italic: "italic",
};

function languageFor(preview: ToolPayloadPreview): string | null {
  if (preview.format === "json") return "json";
  if (preview.format === "html") return "markup";
  if (preview.format === "shell") return "bash";
  return null;
}

function classesFromProperties(properties: unknown): string[] | null {
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return null;
  const record = properties as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "className")) return null;
  const value = record.className;
  const classes = typeof value === "string" ? value.split(/\s+/) : Array.isArray(value) ? value : [];
  if (!classes.every((item) => typeof item === "string")) return null;
  return classes as string[];
}

export function renderToolPayloadHighlight(
  preview: ToolPayloadPreview,
  tokenize: Tokenize = (text, language) => refractor.highlight(text, language),
): ToolPayloadHighlight {
  const language = languageFor(preview);
  if (!language) return { highlighted: false, content: preview.text };

  let visited = 0;
  let key = 0;
  const walk = (node: unknown, root = false): ReactNode => {
    visited += 1;
    if (visited > TOOL_PAYLOAD_MAX_AST_NODES || !node || typeof node !== "object" || Array.isArray(node)) {
      throw new Error("unsafe syntax tree");
    }
    const record = node as Record<string, unknown>;
    if (record.type === "text" && typeof record.value === "string") return record.value;
    if (record.type === "root" && root && Array.isArray(record.children)) {
      return record.children.map((child) => walk(child));
    }
    if (record.type !== "element" || record.tagName !== "span" || !Array.isArray(record.children)) {
      throw new Error("unknown syntax node");
    }
    const classes = classesFromProperties(record.properties);
    if (!classes?.includes("token")) throw new Error("unknown syntax class");
    const tokenClasses = classes.filter((className) => className !== "token");
    if (tokenClasses.some((className) => !Object.hasOwn(TOKEN_CLASS_TO_STYLE, className))) {
      throw new Error("unknown syntax token");
    }
    const className = tokenClasses[0] ? TOKEN_CLASS_TO_STYLE[tokenClasses[0]] : undefined;
    key += 1;
    return createElement(
      "span",
      { className, key },
      record.children.map((child) => walk(child)),
    );
  };

  try {
    const tree = tokenize(preview.text, language);
    return { highlighted: true, content: walk(tree, true) };
  } catch {
    return { highlighted: false, content: preview.text };
  }
}
