/**
 * The project's workspace ignore policy.
 *
 * `somic.runtime.json` may list paths Studio must never copy between the
 * Vercel Sandbox and the project, nor keep as project files — generated
 * caches, dependency folders, build scratch. Project paths have no built-in
 * name exclusions; the list controls which names are omitted.
 *
 * The syntax is the smallest useful subset of `.gitignore`. The host evaluates
 * rules in order: the last matching rule wins, and `!` re-includes a path only
 * when none of its parent folders remains excluded. The in-sandbox scanner
 * receives only positive rules that no later negation can override:
 *
 *   - `name` (no slash): any file or folder with that name, at any depth.
 *     `*` matches any run of characters inside one name (`*.log`). A leading
 *     `**` + `/` means the same thing. The scanner uses `find -name`.
 *   - `/a/b` or `a/b` (a slash before the end): exactly that path from the
 *     project root, and everything below it. Literal, no wildcards. The
 *     scanner uses `find -path ./a/b`.
 *   - A trailing `/` means folders only, as in `.gitignore`: `build/` skips a
 *     `build` folder but still carries a script file named `build`. The
 *     scanner puts such an entry in its folder-prune clause only.
 *   - Blank lines and `#` comments are skipped.
 *
 * Anything else is skipped with a warning rather than guessed at. Skipping an
 * entry makes Studio copy MORE, never less, so a typo can cost space but never
 * lose a file. Conservative scanner push-down may copy more into the host
 * filter, but never prunes a path the ordered host verdict keeps.
 */

import type { SandboxHandle } from "@/sandbox/backend.ts";
import { PROJECT_DRIVE_OPS_SCRIPT } from "@/sandbox/project-vm-drive-ops.ts";
import { createLogger } from "@/shared/logger.ts";
import { DEV_SERVER_CONFIG_FILE, parseRuntimeIgnoreSetting } from "./dev-server-config.ts";
import { readFileAtBoundedResult } from "./directory-fd.ts";

const log = createLogger("workspace-ignore");

export interface WorkspaceIgnoreRule {
  /**
   * `name`: one path segment, `*` the only wildcard, matched against every
   * segment. `path`: a literal project-relative path, matching it and every
   * path below it.
   */
  readonly kind: "name" | "path";
  readonly pattern: string;
  /** Written with a trailing `/`: the entry names folders, never a file. */
  readonly directoryOnly: boolean;
  /** A leading `!`: a matching path is carried instead of ignored. */
  readonly negated?: boolean;
}

export type WorkspaceIgnoreRules = readonly WorkspaceIgnoreRule[];

export const NO_WORKSPACE_IGNORE_RULES: WorkspaceIgnoreRules = Object.freeze([]);

export interface LoadedWorkspaceIgnoreRules {
  rules: WorkspaceIgnoreRules;
  /** Human-readable reasons an entry (or the whole setting) was not applied. */
  warnings: string[];
}

export const MAX_WORKSPACE_IGNORE_ENTRIES = 256;
export const MAX_WORKSPACE_IGNORE_ENTRY_LENGTH = 255;
export const MAX_WORKSPACE_IGNORE_FILE_BYTES = 64 * 1024;
export const MAX_RUNTIME_CONFIG_BYTES = 64 * 1024;

// `?`, `[`, `]` and `\` are glob syntax to `find`; they are refused so a name
// is either literal or uses `*` alone, which both sides treat identically.
const UNSUPPORTED_ENTRY_CHARACTERS = /[?[\]\\]/;
function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 0x20 || codePoint === 0x7f;
  });
}

type CompiledEntry =
  | { kind: "rule"; rule: WorkspaceIgnoreRule }
  | { kind: "blank" }
  | { kind: "invalid"; reason: string };

function compileEntry(raw: string): CompiledEntry {
  let entry = raw.trim();
  if (!entry || entry.startsWith("#")) return { kind: "blank" };
  const escapedLeadingBang = entry.startsWith("\\!");
  if (escapedLeadingBang) entry = entry.slice(1);
  const negated = !escapedLeadingBang && entry.startsWith("!");
  if (negated) entry = entry.slice(1);
  if (entry.length > MAX_WORKSPACE_IGNORE_ENTRY_LENGTH) {
    return { kind: "invalid", reason: `longer than ${MAX_WORKSPACE_IGNORE_ENTRY_LENGTH} characters` };
  }
  if (hasControlCharacter(entry)) return { kind: "invalid", reason: "contains a control character" };
  // A lone surrogate reaches `find` as U+FFFD and would match names the host
  // matcher never matches — the one disagreement that could look like a delete.
  if (!entry.isWellFormed()) return { kind: "invalid", reason: "is not valid Unicode text" };
  if (UNSUPPORTED_ENTRY_CHARACTERS.test(entry)) {
    return { kind: "invalid", reason: "only the * wildcard is supported (no ?, [ ], or \\)" };
  }
  const directoryOnly = entry.endsWith("/");
  let body = directoryOnly ? entry.slice(0, -1) : entry;
  let anchored = false;
  if (body.startsWith("/")) {
    anchored = true;
    body = body.slice(1);
  } else if (body.startsWith("**/")) {
    body = body.slice(3);
    // `**/a/b` means a/b at any depth; a path rule would silently narrow it.
    if (body.includes("/")) return { kind: "invalid", reason: "**/ is only supported before a plain name" };
  }
  if (!body) return { kind: "invalid", reason: "names no path" };
  if (body.includes("**")) return { kind: "invalid", reason: "** is only supported as a leading **/" };
  if (body.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    return { kind: "invalid", reason: "has an empty, . or .. path segment" };
  }
  if (anchored || body.includes("/")) {
    if (body.includes("*")) {
      return { kind: "invalid", reason: "* is only supported in a plain name, not in a path with /" };
    }
    return {
      kind: "rule",
      rule: { kind: "path", pattern: body, directoryOnly, ...(negated ? { negated: true } : {}) },
    };
  }
  return {
    kind: "rule",
    rule: { kind: "name", pattern: body, directoryOnly, ...(negated ? { negated: true } : {}) },
  };
}

/**
 * Compile raw entries (array items or ignore-file lines). `protectedPaths` are
 * files Studio must always carry — the config itself and the ignore file it
 * names — so any entry that would match one of them is skipped.
 */
export function compileWorkspaceIgnoreEntries(
  entries: readonly string[],
  protectedPaths: readonly string[],
): LoadedWorkspaceIgnoreRules {
  for (const raw of entries) {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("!") || trimmed.startsWith("\\!")) continue;
    const compiled = compileEntry(raw);
    if (compiled.kind === "invalid") {
      return {
        rules: NO_WORKSPACE_IGNORE_RULES,
        warnings: [
          `ignore entry "${trimmed}" could not be applied: ${compiled.reason}, so no ignore rules were applied`,
        ],
      };
    }
  }
  const rules: WorkspaceIgnoreRule[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  const hasNegation = entries.some((raw) => raw.trim().startsWith("!") && !raw.trim().startsWith("\\!"));
  let capWarningNeeded = false;
  for (const raw of entries) {
    const compiled = compileEntry(raw);
    if (compiled.kind === "blank") continue;
    if (rules.length >= MAX_WORKSPACE_IGNORE_ENTRIES) {
      if (compiled.kind === "rule" && compiled.rule.negated) {
        return {
          rules: NO_WORKSPACE_IGNORE_RULES,
          warnings: [
            `ignore entry "${raw.trim()}" appears after the ${MAX_WORKSPACE_IGNORE_ENTRIES}-entry limit, so no ignore rules were applied`,
          ],
        };
      }
      capWarningNeeded = true;
      continue;
    }
    if (compiled.kind === "invalid") {
      warnings.push(`ignore entry "${raw.trim()}" skipped: ${compiled.reason}`);
      continue;
    }
    const guarded = compiled.rule.negated
      ? undefined
      : protectedPaths.find((path) => matchesWorkspaceIgnoreRules(path, [compiled.rule]));
    if (guarded) {
      warnings.push(`ignore entry "${raw.trim()}" skipped: it would stop Studio from copying ${guarded}`);
      continue;
    }
    const key = scannerArg(compiled.rule);
    if (!hasNegation && seen.has(key)) continue;
    seen.add(key);
    rules.push(compiled.rule);
  }
  if (capWarningNeeded) warnings.push(`ignore entries after the first ${MAX_WORKSPACE_IGNORE_ENTRIES} were skipped`);
  return { rules, warnings };
}

/** `*`-only wildcard match of one path segment; leftmost-first is exact for `*`. */
function segmentMatches(pattern: string, segment: string): boolean {
  const parts = pattern.split("*");
  if (parts.length === 1) return pattern === segment;
  const first = parts[0] ?? "";
  const last = parts[parts.length - 1] ?? "";
  if (segment.length < first.length + last.length) return false;
  if (!segment.startsWith(first) || !segment.endsWith(last)) return false;
  let cursor = first.length;
  const end = segment.length - last.length;
  for (const part of parts.slice(1, -1)) {
    if (!part) continue;
    const found = segment.indexOf(part, cursor);
    if (found === -1 || found + part.length > end) return false;
    cursor = found + part.length;
  }
  return true;
}

function ruleMatchesLevel(rule: WorkspaceIgnoreRule, relPath: string, isDirectory: boolean): boolean {
  if (rule.directoryOnly && !isDirectory) return false;
  if (rule.kind === "path") return relPath === rule.pattern;
  return segmentMatches(rule.pattern, relPath.slice(relPath.lastIndexOf("/") + 1));
}

/**
 * Does a `/`-separated project-relative path fall under one of the rules?
 * Splits on `/` only, exactly like `find` sees a Linux path. Every segment
 * before the last is a folder; the last is a folder only when `isDirectory`.
 * A folder-only rule therefore matches a file only through a parent folder,
 * which is what `find -type d … -prune` does.
 */
export function matchesWorkspaceIgnoreRules(
  relPath: string,
  rules: WorkspaceIgnoreRules,
  isDirectory = false,
): boolean {
  if (rules.length === 0 || !relPath) return false;
  const segments = relPath.split("/");
  for (let depth = 1; depth <= segments.length; depth += 1) {
    const candidate = segments.slice(0, depth).join("/");
    const candidateIsDirectory = depth < segments.length || isDirectory;
    let verdict: boolean | undefined;
    for (const rule of rules) {
      if (ruleMatchesLevel(rule, candidate, candidateIsDirectory)) verdict = rule.negated !== true;
    }
    if (verdict === true) return true;
  }
  return false;
}

function lastSegment(pattern: string): string {
  return pattern.slice(pattern.lastIndexOf("/") + 1);
}

function laterNegationCouldOverride(positive: WorkspaceIgnoreRule, negation: WorkspaceIgnoreRule): boolean {
  if (positive.kind === "name" && negation.kind === "name") {
    return (
      segmentMatches(positive.pattern, negation.pattern) ||
      segmentMatches(negation.pattern, positive.pattern) ||
      (positive.pattern.includes("*") && negation.pattern.includes("*"))
    );
  }
  if (positive.kind === "name") return segmentMatches(positive.pattern, lastSegment(negation.pattern));
  if (negation.kind === "path") return positive.pattern === negation.pattern;
  return segmentMatches(negation.pattern, lastSegment(positive.pattern));
}

/** Positive rules safe for mechanisms that cannot express ordered negation. */
export function negationSafeIgnoreRules(rules: WorkspaceIgnoreRules): WorkspaceIgnoreRule[] {
  return rules.filter((rule, index) => {
    if (rule.negated) return false;
    return !rules.slice(index + 1).some((later) => later.negated && laterNegationCouldOverride(rule, later));
  });
}

function scannerArg(rule: WorkspaceIgnoreRule): string {
  return `${rule.directoryOnly ? "dir-" : ""}${rule.kind}:${rule.pattern}`;
}

/**
 * Rules as scanner argv data, never shell text: `name:` / `path:` for files
 * and folders, `dir-name:` / `dir-path:` for folder-only entries.
 */
export function workspaceIgnoreScannerArgs(rules: WorkspaceIgnoreRules): string[] {
  return negationSafeIgnoreRules(rules).map(scannerArg);
}

export type WorkspaceIgnoreFileRead = { kind: "data"; bytes: Uint8Array } | { kind: "absent" } | { kind: "unreadable" };

/** Reads one project-relative file from the tree being copied, bounded to `maxBytes`. */
export type WorkspaceIgnoreFileReader = (relPath: string, maxBytes: number) => Promise<WorkspaceIgnoreFileRead>;

export interface LoadedProjectIgnoreSetting extends LoadedWorkspaceIgnoreRules {
  /**
   * False when the project HAS a setting that could not be applied at all —
   * unreadable or invalid config, a wrong `ignore` type, a missing ignore file.
   * An absent config or field, or a list with skipped entries, is usable.
   */
  usable: boolean;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

function decode(read: WorkspaceIgnoreFileRead, maxBytes: number): string | null {
  if (read.kind !== "data" || read.bytes.byteLength > maxBytes) return null;
  try {
    return UTF8.decode(read.bytes);
  } catch {
    return null;
  }
}

function unusable(warnings: string[]): LoadedProjectIgnoreSetting {
  return { rules: NO_WORKSPACE_IGNORE_RULES, warnings, usable: false };
}

/**
 * Load the project's ignore rules from whichever tree is being copied: the
 * host project for a push or a durable sync, the Vercel Sandbox for a pull.
 * Never throws — an unreadable setting applies no rules and says why.
 */
export async function loadWorkspaceIgnoreRules(read: WorkspaceIgnoreFileReader): Promise<LoadedProjectIgnoreSetting> {
  const configRead = await read(DEV_SERVER_CONFIG_FILE, MAX_RUNTIME_CONFIG_BYTES).catch(
    (): WorkspaceIgnoreFileRead => ({ kind: "unreadable" }),
  );
  if (configRead.kind === "absent") return { rules: NO_WORKSPACE_IGNORE_RULES, warnings: [], usable: true };
  const configText = decode(configRead, MAX_RUNTIME_CONFIG_BYTES);
  if (configText === null) {
    return unusable([`${DEV_SERVER_CONFIG_FILE} could not be read, so its ignore list was not applied`]);
  }
  const { setting, warnings } = parseRuntimeIgnoreSetting(configText);
  if (setting.kind === "none") {
    return warnings.length > 0 ? unusable(warnings) : { rules: NO_WORKSPACE_IGNORE_RULES, warnings, usable: true };
  }
  if (setting.kind === "list") {
    const compiled = compileWorkspaceIgnoreEntries(setting.entries, [DEV_SERVER_CONFIG_FILE]);
    return { rules: compiled.rules, warnings: [...warnings, ...compiled.warnings], usable: true };
  }
  const fileRead = await read(setting.path, MAX_WORKSPACE_IGNORE_FILE_BYTES).catch(
    (): WorkspaceIgnoreFileRead => ({ kind: "unreadable" }),
  );
  const fileText = decode(fileRead, MAX_WORKSPACE_IGNORE_FILE_BYTES);
  if (fileText === null) {
    return unusable([
      ...warnings,
      `ignore file ${setting.path} ${fileRead.kind === "absent" ? "does not exist" : "could not be read"}, so no ignore rules were applied`,
    ]);
  }
  const compiled = compileWorkspaceIgnoreEntries(fileText.split(/\r?\n/), [DEV_SERVER_CONFIG_FILE, setting.path]);
  return { rules: compiled.rules, warnings: [...warnings, ...compiled.warnings], usable: true };
}

/** Host reader: descriptor-bound, no-follow, bounded — the same read durable sync uses. */
export function hostWorkspaceIgnoreFileReader(rootFd: number): WorkspaceIgnoreFileReader {
  return async (relPath, maxBytes) => {
    try {
      const read = readFileAtBoundedResult(rootFd, relPath, maxBytes);
      if (read.kind === "data") return { kind: "data", bytes: read.data };
      return read.kind === "absent" ? { kind: "absent" } : { kind: "unreadable" };
    } catch {
      return { kind: "unreadable" };
    }
  };
}

const SANDBOX_IGNORE_FILE_READ_TIMEOUT_MS = 30_000;

/**
 * Vercel Sandbox reader for a pull. The bytes are the agent's own output and
 * only ever narrow what the host accepts. The read runs on the root lane over a
 * tree the chat can change, so it goes through the no-follow Drive walker: a
 * shell check-then-`head` would follow a link swapped in after the check and
 * hand root's read of another chat's login to the ignore warnings.
 */
export function sandboxWorkspaceIgnoreFileReader(
  sandbox: Pick<SandboxHandle, "runCommand">,
  projectRoot: string,
): WorkspaceIgnoreFileReader {
  return async (relPath, maxBytes) => {
    const result = await sandbox.runCommand(
      "/usr/bin/python3",
      ["-I", "-c", PROJECT_DRIVE_OPS_SCRIPT, projectRoot, "read", relPath, String(maxBytes)],
      { timeoutMs: SANDBOX_IGNORE_FILE_READ_TIMEOUT_MS, trustedControlPlane: "file-bridge" },
    );
    return parseDriveOpsFileRead(result.exitCode, result.stdout);
  };
}

/** One `PROJECT_DRIVE_OPS_SCRIPT … read` answer as a file read; anything unexpected is unreadable. */
export function parseDriveOpsFileRead(exitCode: number, stdout: string): WorkspaceIgnoreFileRead {
  if (exitCode !== 0) return { kind: "unreadable" };
  try {
    const parsed = JSON.parse(stdout) as { result?: unknown; base64?: unknown };
    if (parsed.result === "absent") return { kind: "absent" };
    if (parsed.result === "data" && typeof parsed.base64 === "string") {
      return { kind: "data", bytes: Buffer.from(parsed.base64, "base64") };
    }
  } catch {}
  return { kind: "unreadable" };
}

/** Load and log: a skipped entry is visible in the worker log, never a failed turn. */
export async function loadProjectIgnoreRules(
  read: WorkspaceIgnoreFileReader,
  context: Readonly<Record<string, string | null | undefined>>,
): Promise<WorkspaceIgnoreRules> {
  return (await loadAndReport(read, context)).rules;
}

async function loadAndReport(
  read: WorkspaceIgnoreFileReader,
  context: Readonly<Record<string, string | null | undefined>>,
): Promise<LoadedProjectIgnoreSetting> {
  const loaded = await loadWorkspaceIgnoreRules(read);
  if (loaded.warnings.length > 0) {
    log.warn(`${DEV_SERVER_CONFIG_FILE} ignore entries were not applied`, { ...context, warnings: loaded.warnings });
  }
  return loaded;
}

/**
 * The rules for one pull: the Vercel Sandbox copy, because the agent may have
 * written `ignore` during this very turn. When that copy exists but cannot be
 * applied at all (a half-written edit, say), the project's saved host copy —
 * the one this turn's push used — stands in, so one broken save cannot turn
 * every rule off and send the caches home.
 */
export async function loadPullProjectIgnoreRules(input: {
  sandbox: Pick<SandboxHandle, "runCommand">;
  sandboxProjectRoot: string;
  hostRootFd: number;
  context: Readonly<Record<string, string | null | undefined>>;
}): Promise<WorkspaceIgnoreRules> {
  const fromSandbox = await loadAndReport(sandboxWorkspaceIgnoreFileReader(input.sandbox, input.sandboxProjectRoot), {
    ...input.context,
    copy: "sandbox",
  });
  if (fromSandbox.usable) return fromSandbox.rules;
  return (await loadAndReport(hostWorkspaceIgnoreFileReader(input.hostRootFd), { ...input.context, copy: "host" }))
    .rules;
}
