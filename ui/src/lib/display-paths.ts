/**
 * The chat's one display layer for machine paths and agent names.
 *
 * The agent runs inside a sandbox, so commands, tool inputs, results, errors and
 * agent names carry the runtime's absolute paths
 * (`/vercel/sandbox/artifacts/projects/<id>/ui/src/a.tsx`). People should read
 * `./ui/src/a.tsx`. Every chat surface that shows such text routes it through
 * `displayPaths` (free text) or `displayAgentName` (an agent's title); none
 * rewrites paths on its own.
 *
 * Display only: copy buttons, links and the stored events keep the raw text.
 */

import type { AgentEventEnvelope } from "../api/agent-session";
import { isSubagentEnvelope } from "./agent-transcript-groups";
import { safeOwnDataValue } from "./tool-payload-preview";
import { displayWorkspacePaths } from "./workspace-link";

const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * An absolute path in free text. It starts a token (never the path part of a URL,
 * `a/b`, `./x` or `~/x`) and stops at whitespace, quotes, shell operators,
 * brackets, `,` and `:` — so `file.py:12` keeps its line number outside.
 */
const ABSOLUTE_PATH = /(?<![\w.~/-])\/(?=[^\s/])[^\s'"`<>|;&()[\]{},:*?!$\\]+/;
/**
 * A URL, kept whole: its path is the site's, not the machine's. The scheme is capped at 20
 * characters so a long dotted run (`a.b.c.…`) is not rescanned from every word boundary.
 */
const SCHEME_URL = /\b[a-z][a-z0-9+.-]{0,19}:\/\/[^\s'"`<>]*/;
const URL_OR_ABSOLUTE_PATH = new RegExp(`${SCHEME_URL.source}|${ABSOLUTE_PATH.source}`, "gi");
const FILE_URL_PREFIX = /^file:\/\//i;
/** A sandbox path given as a URL query value (`?path=/vercel/…`). */
const RUNTIME_QUERY_VALUE = /=(\/vercel(?=[/&#]|$)[^&#]*)/g;
const RUNTIME_PREFIX = "/vercel/";
/** Scratch roots whose long paths keep their first folder and as much of the end as fits. */
const TEMP_ROOT = /^\/(?:tmp|private\/tmp|var\/folders)\//;
const MAX_PATH_CHARS = 48;
const ELLIPSIS = "…";

/** Sandbox folders the platform owns, as the plain place they are. */
const PLATFORM_FOLDER_LABELS: readonly (readonly [RegExp, string])[] = [
  [/^\.somic-chat-contexts/, "chat context"],
  [/^\.somic-agent-children$/, "sub-agent workspace"],
  [/^\.somic-(?:app-)?runtimes$/, "app runtime"],
  [/^\.somic-cache$/, "cache"],
  [/^\.somic-project-drive$/, "project drive"],
];
const DEFAULT_PLATFORM_LABEL = "agent workspace";

interface DisplayPathsOptions {
  /**
   * `false` keeps every path's length: only the workspace root and the sandbox's own folders
   * are rewritten. Code the agent wrote (`code`, `pre`) reads this way, so a hand-picked path
   * is never cut.
   */
  shorten?: boolean;
}

/**
 * Free text with every machine path made readable: the task workspace root reads
 * `./` (`cd /vercel/sandbox/artifacts/projects/<id>/src` → `cd ./src`), the
 * platform's own sandbox folders read as short labels (`chat context/…`,
 * `agent workspace/…`), and a long scratch path (`/tmp`, `/private/tmp`,
 * `/var/folders`) keeps its first folder and its end (`/tmp/…/build/report.json`).
 * A `file://` URL reads as its path; any other URL keeps its own path, though a
 * sandbox path given as a query value is rewritten. Relative paths, other absolute
 * paths and prose pass through; outside a URL's own path the result never contains `/vercel/`, and
 * applying it twice changes nothing.
 */
export function displayPaths(text: string, options: DisplayPathsOptions = {}): string {
  if (!text.includes("/")) return text;
  const shorten = options.shorten !== false;
  return text.replace(URL_OR_ABSOLUTE_PATH, (token) =>
    token.startsWith("/") ? displayPathToken(token, shorten) : displayUrl(token, shorten),
  );
}

function displayPathToken(token: string, shorten: boolean): string {
  // A sentence's closing dot is prose, not the path.
  const path = token.replace(/\.+$/, "");
  return displayPath(path, shorten) + token.slice(path.length);
}

/** `file:///vercel/…/a.ts:3:5` (a Node or Vite stack frame) reads `./a.ts:3:5`; a site's URL keeps its path. */
function displayUrl(url: string, shorten: boolean): string {
  if (FILE_URL_PREFIX.test(url)) {
    const path = url.replace(FILE_URL_PREFIX, "");
    const shown = displayPaths(path, { shorten });
    return shown === path ? url : shown;
  }
  const query = url.indexOf("?");
  if (query < 0 || !url.includes("=/vercel", query)) return url;
  return (
    url.slice(0, query) +
    url.slice(query).replace(RUNTIME_QUERY_VALUE, (_, path: string) => `=${displayPath(path, false)}`)
  );
}

/** One absolute path, as `displayPaths` shows it. */
function displayPath(path: string, shorten: boolean): string {
  if (!path.startsWith("/")) return path;
  const trailingSlash = path.length > 1 && path.endsWith("/");
  // The task workspace root (any machine, project or legacy task root) is
  // `displayWorkspacePaths`' job; the chat shows the bare root as `./`.
  const inWorkspace = displayWorkspacePaths(path);
  if (inWorkspace !== path) return inWorkspace === "." ? "./" : inWorkspace;
  // A bare `/vercel` is a word (`deploy to /vercel`), not a place in the sandbox.
  const runtime = path.startsWith(RUNTIME_PREFIX);
  let shown = runtime ? runtimePath(path) : path;
  if (shorten && (runtime || TEMP_ROOT.test(path))) shown = shortenLongPath(shown);
  return trailingSlash && !shown.endsWith("/") ? `${shown}/` : shown;
}

/** A path under the runtime's own root, as the place it is: `chat context/…`, `sandbox/…`. */
function runtimePath(path: string): string {
  const segments = path.split("/").filter(Boolean).slice(1);
  const platform = segments.findIndex((segment) => segment.startsWith(".somic-"));
  if (platform >= 0) {
    const folder = segments[platform] ?? "";
    const label = PLATFORM_FOLDER_LABELS.find(([pattern]) => pattern.test(folder))?.[1] ?? DEFAULT_PLATFORM_LABEL;
    const rest = segments.slice(platform + 1);
    // The project, chat or turn id after the folder says nothing to a person.
    if (rest[0] && UUID_SEGMENT.test(rest[0])) {
      rest.shift();
      // A chat context nests one folder per chat under its project; that slug is the chat itself.
      if (folder.startsWith(".somic-chat-contexts") && rest.length > 1) rest.shift();
    }
    return [label, ...rest].join("/");
  }
  if (segments[0] === "sandbox") return ["sandbox", ...segments.slice(1)].join("/");
  return ["system", ...segments].join("/");
}

/** A long sandbox or scratch path keeps its first folder and as much of its end as fits. */
function shortenLongPath(path: string): string {
  if (path.length <= MAX_PATH_CHARS) return path;
  const absolute = path.startsWith("/");
  const segments = path.split("/").filter(Boolean);
  if (segments.length < 3 || segments.includes(ELLIPSIS)) return path;
  const head = `${absolute ? "/" : ""}${segments[0]}`;
  const tail: string[] = [segments[segments.length - 1] as string];
  for (let index = segments.length - 2; index > 0; index -= 1) {
    const candidate = [segments[index] as string, ...tail];
    if (`${head}/${ELLIPSIS}/${candidate.join("/")}`.length > MAX_PATH_CHARS) break;
    tail.unshift(segments[index] as string);
  }
  if (tail.length >= segments.length - 1) return path;
  return `${head}/${ELLIPSIS}/${tail.join("/")}`;
}

const AGENT_NAME_MAX_CHARS = 80;
/** An agent with nothing readable to go by. */
const UNNAMED_AGENT = "Agent";
const COMMAND_TITLE_MAX_WORDS = 4;
const PROMPT_TITLE_MIN_WORDS = 2;
const PROMPT_TITLE_MAX_WORDS = 5;
/** A title comes from a prompt's opening; a long brief is never scanned whole. */
const PROMPT_SCAN_CHARS = 2000;
/** How a prompt addresses its agent before saying the task. */
const PROMPT_OPENER =
  /^(?:(?:hi|hey|hello|ok|okay|now|so)[,!]?\s+|(?:please|kindly)\s+|(?:i|we)(?: really)? (?:need|want|would like) you to\s+|(?:i|we)'d like you to\s+|your (?:task|job|goal|mission) (?:is|will be) to\s+|(?:can|could|would|will) you(?: please)?\s+|you(?: are|'re) (?:an?|the)\s+)/i;
/**
 * Names a provider fills in when the agent has no title of its own: Claude's `task_started`
 * falls back to its `task_type` (`local_bash`, `local_agent`, …) or the literal `task`.
 */
const PLACEHOLDER_AGENT_NAME = /^(?:task|agent|subagent|(?:local|remote)_[a-z_]+)$/i;
/** Programs that are also English verbs: a command only with more evidence (`find . -name x`). */
const PROSE_VERB_PROGRAMS = new Set([
  "cat",
  "echo",
  "find",
  "for",
  "go",
  "head",
  "if",
  "kill",
  "make",
  "sleep",
  "tail",
  "time",
  "touch",
  "while",
]);
/** Programs whose name opening a text means the text is a shell command, not a title. */
const SHELL_PROGRAMS = new Set([
  "awk",
  "bash",
  "bun",
  "bunx",
  "cargo",
  "cat",
  "cd",
  "chmod",
  "cp",
  "curl",
  "deno",
  "docker",
  "echo",
  "env",
  "exec",
  "export",
  "ffmpeg",
  "ffprobe",
  "find",
  "for",
  "gh",
  "git",
  "go",
  "grep",
  "head",
  "if",
  "jq",
  "kill",
  "ln",
  "ls",
  "make",
  "mkdir",
  "mv",
  "node",
  "nohup",
  "npm",
  "npx",
  "pip",
  "pip3",
  "pkill",
  "pnpm",
  "playwright",
  "psql",
  "pytest",
  "python",
  "python3",
  "rg",
  "rm",
  "rsync",
  "sed",
  "sh",
  "sleep",
  "source",
  "sudo",
  "tail",
  "tar",
  "tee",
  "timeout",
  "touch",
  "tsc",
  "tsx",
  "unzip",
  "uv",
  "uvx",
  "vitest",
  "wget",
  "while",
  "xargs",
  "yarn",
  "zsh",
]);
/** Commands that set the stage; a title names the command after them. */
const SETUP_PROGRAMS = new Set([
  "cd",
  "export",
  "set",
  "source",
  ".",
  "sleep",
  "echo",
  "mkdir",
  "unset",
  "trap",
  "wait",
]);
/** Interpreters whose script, not the interpreter, says what the command does. */
const INTERPRETERS = new Set(["bash", "bun", "deno", "node", "python", "python3", "ruby", "sh", "tsx", "uv", "zsh"]);
const SCRIPT_FILE = /\.(?:[cm]?[jt]s|py|rb|sh)$/i;
/** Words a short title drops (`Generate the Act 1 video` → "Generate Act 1 video"). */
const TITLE_FILLER_WORDS = new Set(["a", "an", "the", "please"]);
/** Words that end a prompt's title once it has its verb and object (`… video using the storyboard`). */
const TITLE_BREAK_WORDS = new Set([
  "about",
  "according",
  "after",
  "and",
  "as",
  "at",
  "based",
  "before",
  "by",
  "for",
  "from",
  "in",
  "into",
  "on",
  "so",
  "than",
  "that",
  "then",
  "to",
  "using",
  "via",
  "when",
  "where",
  "which",
  "while",
  "with",
]);

/**
 * An agent's title for the chat. Its own title comes first: the spawn call's `description`
 * (Claude `Task`, OpenCode `task`), shown as written with readable paths — unless it is itself a
 * shell command (`cd /x && ls`), which reads as one like a reported name does. Without one, the first words of the spawn
 * call's `prompt` make a two-to-five word title ("Generate Act 1 video"); then the name its
 * runtime reports (`sub_agent` `agentName`: a Claude task description or a background shell's
 * command, the agent-call runner's "Codex"/"Claude"). A raw command becomes a short "Run …"
 * title (no paths, flags or variables); an opaque id, a provider placeholder (`task`,
 * `local_bash`) or nothing reads "Agent". Never a `/vercel/` path.
 */
export function displayAgentName(source: {
  description?: string | null | undefined;
  name?: string | null | undefined;
  prompt?: string | null | undefined;
}): string {
  return (
    agentTitle(source.description, describesCommand) ??
    promptTitle(source.prompt) ??
    agentTitle(source.name, looksLikeCommand) ??
    UNNAMED_AGENT
  );
}

/** The `ordinal`-th agent with no name of its own: "Agent", then "Agent 2", … */
function unnamedAgentName(ordinal: number): string {
  return ordinal > 1 ? `${UNNAMED_AGENT} ${ordinal}` : UNNAMED_AGENT;
}

/** Spawn tools across providers: Claude `Task` / `Agent`, OpenCode `task`. */
const AGENT_SPAWN_TOOLS: ReadonlySet<string> = new Set(["task", "agent"]);

export function isAgentSpawnTool(toolName: string): boolean {
  return AGENT_SPAWN_TOOLS.has(toolName.toLowerCase());
}

/**
 * A transcript's agents, named as their events stream in: an agent reported under its spawn
 * call's id goes by that call's description or prompt (as `summarizeLiveActivity` names it), else by
 * the name it reports; agents with no name are numbered in the order they appear ("Agent",
 * "Agent 2"), so several stay distinguishable.
 */
export class AgentNames {
  private readonly spawns = new Map<
    string,
    { description: string | null; prompt: string | null; agentType: string | null }
  >();
  private readonly reported = new Map<string, string>();
  private readonly ordinals = new Map<string, number>();

  /** Notes a tool call; a spawn call names the agent later reported under its id. */
  noteToolUse(toolName: string, toolUseId: string, input: unknown): void {
    if (!isAgentSpawnTool(toolName)) return;
    this.spawns.set(toolUseId, {
      description: inputText(input, "description"),
      prompt: inputText(input, "prompt"),
      agentType: inputText(input, "subagent_type"),
    });
  }

  /** The agent's shown name, given the name a `sub_agent` event reports for it (if any). */
  name(subagentId: string, reportedName?: string | null): string {
    // The first name an agent reports stays: a later event (often a completion) may repeat a default.
    if (reportedName && !this.reported.has(subagentId)) this.reported.set(subagentId, reportedName);
    const spawn = this.spawns.get(subagentId);
    const shown = displayAgentName({
      description: spawn?.description,
      prompt: spawn?.prompt,
      name: this.reported.get(subagentId) ?? spawn?.agentType,
    });
    if (shown !== UNNAMED_AGENT) return shown;
    let ordinal = this.ordinals.get(subagentId);
    if (ordinal === undefined) {
      ordinal = this.ordinals.size + 1;
      this.ordinals.set(subagentId, ordinal);
    }
    return unnamedAgentName(ordinal);
  }

  /** A new turn numbers its unnamed agents from "Agent" again, as its own activity card does. */
  startTurn(): void {
    this.ordinals.clear();
  }
}

/**
 * Every `sub_agent` event in a transcript (by envelope id) → the agent's shown name in that event's
 * turn, read through `AgentNames`. Unnamed agents are numbered per turn, matching the turn-scoped
 * activity card and Summary; an agent still reporting in a later turn is numbered there as that
 * turn's card numbers it, while its earlier rows keep the name they had.
 */
export function nameTranscriptAgents(envelopes: readonly AgentEventEnvelope[]): ReadonlyMap<string, string> {
  const names = new AgentNames();
  const shown = new Map<string, string>();
  for (const envelope of envelopes) {
    const { content } = envelope;
    // A sub-agent's own user message is not a new turn (the turn splitter in `turn-work-preview.ts` agrees).
    if (content.type === "message" && content.role === "user") {
      if (!isSubagentEnvelope(envelope)) names.startTurn();
    } else if (content.type === "tool_use") names.noteToolUse(content.toolName, content.toolUseId, content.input);
    else if (content.type === "sub_agent") shown.set(envelope.id, names.name(content.subagentId, content.agentName));
  }
  return shown;
}

function inputText(input: unknown, key: string): string | null {
  if (!input || typeof input !== "object") return null;
  const value = safeOwnDataValue(input, key);
  return typeof value === "string" && value.trim() ? value : null;
}

function agentTitle(raw: string | null | undefined, isCommand: (text: string) => boolean): string | null {
  const text = raw?.trim();
  if (!text || isOpaqueId(text) || PLACEHOLDER_AGENT_NAME.test(text)) return null;
  if (isCommand(text)) return /^(?:\/|\.\/|~\/)\S*$/.test(text) ? pathTitle(text) : commandTitle(text);
  // Inline code marks (`auth.ts`) are markdown, not part of the title.
  const shown = displayPaths(text.replace(/`/g, "").replace(/\s+/g, " "));
  return shown.length > AGENT_NAME_MAX_CHARS ? `${shown.slice(0, AGENT_NAME_MAX_CHARS - 1).trimEnd()}…` : shown;
}

/** A tool-use id, task id or UUID: one token that is mostly machine. */
function isOpaqueId(text: string): boolean {
  if (/\s/.test(text)) return false;
  if (UUID_SEGMENT.test(text)) return true;
  if (/^(?:toolu|call|task|agent|bg|subagent)[_-][\w-]{6,}$/i.test(text)) return true;
  return (text.match(/\d/g)?.length ?? 0) >= 4 && /^[\w-]+$/.test(text);
}

/** A path, a quoted path, or a variable assignment (`S=/vercel/… && …`) opens it. */
function opensLikeCommand(text: string): boolean {
  return /^["']?(?:\/|\.\/|~\/)/.test(text) || /^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=/.test(text);
}

/**
 * A description that is a shell command (`cd /x && ls`, `gh pr checks 1 --watch`). Descriptions
 * are written as prose, so an English-verb program (`tail the deploy logs; report errors`) is a
 * command here only with a path after it.
 */
function describesCommand(text: string): boolean {
  if (!looksLikeCommand(text)) return false;
  const first = text.split(/\s/, 1)[0] ?? "";
  return !PROSE_VERB_PROGRAMS.has(first) || /(?:^|\s)["']?(?:\.{1,2}|~)?\//.test(text);
}

/**
 * A reported name that is a shell command: it opens with a path, an assignment or a lowercase
 * program. A title opens with a word ("Run tests && lint", "Review `auth.ts` changes"); an
 * English verb that is also a program (`find dead exports`, `make hero responsive`) is a
 * command only with a flag, a path, a variable or an operator after it.
 */
function looksLikeCommand(text: string): boolean {
  if (opensLikeCommand(text)) return true;
  const first = text.split(/\s/, 1)[0] ?? "";
  if (!/^[a-z][\w.+-]*$/.test(first)) return false;
  const operator = /&&|\|\||\s\|\s|\$\(|\$\{?[A-Za-z_]/.test(text);
  const flag = /\s--?[a-z]/i.test(text);
  if (PROSE_VERB_PROGRAMS.has(first)) return operator || flag || /;\s|\$|=|(?:^|\s)["']?(?:\.{1,2}|~)?\//.test(text);
  return SHELL_PROGRAMS.has(first) || operator || flag;
}

/**
 * An agent named by its definition file reads as that file: `…/agents/code-review.md` →
 * "Code review", `…/agents/review.md` → "Review agent".
 */
function pathTitle(path: string): string | null {
  const file = path.split("/").filter(Boolean).at(-1);
  if (!file || isOpaqueId(file)) return null;
  const stem = file
    .replace(/\.[a-z0-9]{1,6}$/i, "")
    .replace(/[-_.]+/g, " ")
    .trim();
  if (!stem) return null;
  const title = `${stem[0]?.toUpperCase()}${stem.slice(1)}`;
  return stem.includes(" ") ? title : `${title} agent`;
}

/**
 * `cd /x && bun test src/a.test.ts --watch` → "Run bun test", `S=/x; python3 $S/gen.py` →
 * "Run gen.py", `G=/x/bin/gh; sleep 240; $G pr checks 1` → "Run gh pr checks": the first
 * command after any setup, its program and plain sub-command words. Setup alone (`cd /x`)
 * names nothing, so the agent reads as unnamed.
 */
function commandTitle(command: string): string | null {
  const inner = command.match(/^\S*\b(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/)?.[2] ?? command;
  // `NAME=/path/to/program` lets a later `$NAME …` step still name its program.
  const variables = new Map<string, string>();
  for (const match of inner.matchAll(/(?:^|[\s;&|])([A-Za-z_][A-Za-z0-9_]*)=(['"]?)([^\s;&|'"]+)\2/g))
    if (match[1] && match[3]) variables.set(match[1], match[3]);
  const step = inner
    .split(/&&|\|\||;|\||\n/)
    .map((part) => commandWords(part, variables))
    .find((words) => words.length > 0 && !SETUP_PROGRAMS.has(words[0] as string));
  return step ? `Run ${step.join(" ")}` : null;
}

/** One shell step's title words: no assignments, wrappers, paths, flags or variables. */
function commandWords(step: string, variables: ReadonlyMap<string, string>): string[] {
  const tokens = step
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/^['"]+|['"]+$/g, ""))
    .filter(Boolean);
  let index = 0;
  // Shell keywords, wrappers and `NAME=value` prefixes come before the program.
  while (index < tokens.length) {
    const token = tokens[index] as string;
    if (/^(?:do|then|else|time|nohup|sudo|exec|env|export)$/.test(token) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token))
      index += 1;
    else if (token === "timeout") index += 2;
    else break;
  }
  const programToken = tokens[index]?.replace(
    /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/,
    (whole, name: string) => variables.get(name) ?? whole,
  );
  const program = programWord(programToken);
  if (!program || /^(?:for|while|if|until|case|fi|done|esac)$/.test(program)) return [];
  const words = [program];
  const script = tokens[index + 1];
  if (INTERPRETERS.has(program) && script && SCRIPT_FILE.test(script)) {
    // `$S/gen.py` still names its file.
    const file = programWord(script.split("/").at(-1));
    if (file) return [file];
  }
  for (const token of tokens.slice(index + 1)) {
    if (words.length >= COMMAND_TITLE_MAX_WORDS || !/^[A-Za-z][\w-]*$/.test(token) || token.length > 24) break;
    words.push(token);
  }
  return words;
}

/** A program token as a word: a path reads as its file name; a variable or an id is no word. */
function programWord(token: string | undefined): string | null {
  if (!token || token.includes("$")) return null;
  const file = token.split(/[/\\]/).filter(Boolean).at(-1);
  if (!file || !/^[\w.+-]+$/.test(file) || isOpaqueId(file)) return null;
  return file;
}

/**
 * A short title from an agent's prompt: the first sentence that yields one, past headings,
 * blank lines and openers ("I need you to", "Your task is to", "Can you", "Please", "You are
 * a"), as its opening verb and object — two to five words, without articles, paths or what
 * follows a connective (`Generate the Act 1 video using /vercel/…/storyboard.md` → "Generate
 * Act 1 video").
 */
function promptTitle(prompt: string | null | undefined): string | null {
  if (!prompt) return null;
  // A prompt that is itself a shell command names its work like a reported command does.
  const firstLine = prompt.trimStart().split("\n", 1)[0]?.trim() ?? "";
  if (/\s/.test(firstLine) && looksLikeCommand(firstLine)) return commandTitle(firstLine);
  for (const line of prompt.slice(0, PROMPT_SCAN_CHARS).split("\n")) {
    const text = line.trim();
    if (!text || /^(?:#{1,6}\s|```|[-*_=]{3,}$)/.test(text)) continue;
    for (const sentence of text.split(/(?<=[.!?:])\s+/)) {
      const title = sentenceTitle(sentence);
      if (title) return title;
    }
  }
  return null;
}

function sentenceTitle(sentence: string): string | null {
  let text = sentence.trim();
  for (let previous = ""; previous !== text; ) {
    previous = text;
    text = text.replace(PROMPT_OPENER, "");
  }
  const words: string[] = [];
  for (const raw of text.split(/\s+/)) {
    const word = raw.replace(/^[("'`]+|[)"'`.,;:!?]+$/g, "");
    if (!word) continue;
    const plain = /^[\p{L}\p{N}][\p{L}\p{N}'’&+-]*$/u.test(word);
    if (!plain) {
      if (words.length >= PROMPT_TITLE_MIN_WORDS) break;
      continue;
    }
    const lower = word.toLowerCase();
    if (TITLE_FILLER_WORDS.has(lower)) continue;
    if (TITLE_BREAK_WORDS.has(lower) && words.length >= PROMPT_TITLE_MIN_WORDS) break;
    words.push(word);
    if (words.length >= PROMPT_TITLE_MAX_WORDS) break;
  }
  if (words.length < PROMPT_TITLE_MIN_WORDS) return null;
  const title = words.join(" ");
  return `${title[0]?.toUpperCase()}${title.slice(1)}`;
}
