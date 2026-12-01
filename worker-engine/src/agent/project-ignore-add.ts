/**
 * Studio adds `ignore` entries itself (owner directive, 2026-11-25): when a
 * turn-end listing of the project hits its caps, the generated folders it met
 * (`findIgnoreHints`) go into the project's own ignore setting instead of a
 * chat note asking the user to add them. Pure text edits; the caller reads and
 * writes the files, and the chat names exactly what it wrote.
 *
 * Only ever adds: no entry is removed or reordered, and an entry that could
 * hide anything the user re-included with a `!` line (`!apps/api/.venv/`,
 * `!custom/`, `!*.json`) is never added over their choice. A config Studio cannot parse is left
 * untouched: its ignore warning already tells the user why nothing applies.
 * An edit that would push the file past what the loader reads is not made.
 */

import { configSource, DEV_SERVER_CONFIG_FILE, parseRuntimeIgnoreSetting } from "./dev-server-config.ts";
import {
  compileWorkspaceIgnoreEntries,
  MAX_RUNTIME_CONFIG_BYTES,
  MAX_WORKSPACE_IGNORE_ENTRIES,
  MAX_WORKSPACE_IGNORE_FILE_BYTES,
  matchesWorkspaceIgnoreRules,
  type WorkspaceIgnoreRules,
} from "./workspace-ignore-rules.ts";

/** An edit of `somic.runtime.json`, or the ignore file its `ignore` names, which the caller edits next. */
export type IgnoreConfigEdit = { kind: "config"; text: string; added: string[] } | { kind: "file"; path: string };

/** What Studio wrote: the entries and the project file that now holds them. */
export interface AddedIgnoreEntries {
  file: string;
  entries: string[];
}

/** `node_modules/`, `node_modules` and `!node_modules` name the same entry; root-only `/node_modules` does not. */
const entryKey = (entry: string) => entry.trim().replace(/^!/, "").replace(/\/$/, "");

const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

/** Whether `rules` exclude a folder above, or at, the re-included `path`. */
function coversParentOf(path: string, rules: WorkspaceIgnoreRules): boolean {
  const segments = path.split("/");
  return segments.some((_, depth) => matchesWorkspaceIgnoreRules(segments.slice(0, depth + 1).join("/"), rules, true));
}

/**
 * The `entries` not yet in `existing` in any spelling, that none of its `!`
 * lines could re-include, within the entry cap, in order.
 */
function missingEntries(existing: readonly string[], entries: readonly string[]): string[] {
  const present = new Set(existing.map(entryKey));
  const userRules = compileWorkspaceIgnoreEntries(existing, []).rules;
  const room = MAX_WORKSPACE_IGNORE_ENTRIES - existing.filter((line) => line.trim() && !line.startsWith("#")).length;
  const missing: string[] = [];
  for (const entry of entries) {
    if (missing.length >= room || present.has(entryKey(entry))) continue;
    const added = compileWorkspaceIgnoreEntries([entry], []).rules;
    // An excluded folder hides everything inside it, whatever `!` lines follow: drop an entry that could
    // cover anything the user re-included. A negated name (`!custom/`, `!*.json`) matches at any depth,
    // so any of them blocks it; a negated path only when the entry excludes a folder on that path.
    const reincluded = userRules.some(
      (rule) => rule.negated && (rule.kind === "name" || coversParentOf(rule.pattern, added)),
    );
    if (reincluded) continue;
    present.add(entryKey(entry));
    missing.push(entry);
  }
  return missing;
}

/**
 * Add `entries` to the config text (null when the file does not exist yet).
 * Null when there is nothing to add or the config cannot be edited safely.
 * A config Studio creates here holds only these entries. The list goes where
 * the parser reads it, else at the top level.
 */
export function addIgnoreEntriesToConfig(text: string | null, entries: readonly string[]): IgnoreConfigEdit | null {
  if (text === null) {
    const added = missingEntries([], entries);
    return added.length > 0 ? { kind: "config", text: `${JSON.stringify({ ignore: added }, null, 2)}\n`, added } : null;
  }
  const { setting, warnings } = parseRuntimeIgnoreSetting(text);
  if (setting.kind === "file") return { kind: "file", path: setting.path };
  // An invalid config, or an `ignore` of the wrong type: the user's to fix.
  if (setting.kind === "none" && warnings.length > 0) return null;
  const root = JSON.parse(text) as Record<string, unknown>;
  if (root === null || typeof root !== "object" || Array.isArray(root)) return null;
  const existing = setting.kind === "list" ? setting.entries : [];
  const added = missingEntries(existing, entries);
  if (added.length === 0) return null;
  const source = configSource(root);
  const holder = source.ignore != null ? source : root;
  holder.ignore = [...(Array.isArray(holder.ignore) ? holder.ignore : []), ...added];
  const edited = `${JSON.stringify(root, null, 2)}\n`;
  return byteLength(edited) <= MAX_RUNTIME_CONFIG_BYTES ? { kind: "config", text: edited, added } : null;
}

/** Append `entries` to a `.gitignore`-style ignore file, one per line. Null when there is nothing to add. */
export function addIgnoreEntriesToFile(
  text: string,
  entries: readonly string[],
): { text: string; added: string[] } | null {
  const added = missingEntries(text.split(/\r?\n/), entries);
  if (added.length === 0) return null;
  const separator = text === "" || text.endsWith("\n") ? "" : "\n";
  const edited = `${text}${separator}${added.join("\n")}\n`;
  return byteLength(edited) <= MAX_WORKSPACE_IGNORE_FILE_BYTES ? { text: edited, added } : null;
}

/** The chat line saying what Studio added and where; past tense, never a request. */
export function addedIgnoreEntriesMessage(added: AddedIgnoreEntries): string {
  const listed = added.entries.map((entry) => `\`${entry}\``).join(", ");
  const them = added.entries.length === 1 ? "it" : "them";
  const where = added.file === DEV_SERVER_CONFIG_FILE ? `\`ignore\` in ${DEV_SERVER_CONFIG_FILE}` : `\`${added.file}\``;
  return `Studio added ${listed} to ${where}, so Files stops copying ${them}.`;
}
