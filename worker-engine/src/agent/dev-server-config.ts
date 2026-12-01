import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultAgentDevServerCwdOwnership } from "@/agent/dev-server-cwd-ownership.ts";
import { ValidationError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import { DEFAULT_PROJECT_IGNORE } from "./project-ignore-default.ts";

export const DEV_SERVER_CONFIG_FILE = "somic.runtime.json";

const log = createLogger("dev-server-config");

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT_BASE = 43_000;
const DEFAULT_PORT_SPAN = 2_000;
const MAX_COMMAND_LENGTH = 500;

export interface AgentDevServerConfig {
  installCommand: string | null;
  setupCommands: AgentDevServerCommandConfig[];
  devCommand: string;
  services: AgentDevServerServiceConfig[];
  verifyCommands: AgentDevServerCommandConfig[];
  port: number | null;
  host: string;
  healthPath: string;
  previewPath: string;
}

export interface AgentDevServerCommandConfig {
  name: string;
  command: string;
}

export interface AgentDevServerServiceConfig {
  name: string;
  startCommand: string;
  readyCommand: string | null;
  stopCommand: string | null;
}

export interface ResolvedAgentDevServerConfig extends AgentDevServerConfig {
  port: number;
  url: string;
}

export interface PackageJsonLike {
  scripts?: Record<string, unknown>;
}

export const DEFAULT_DEV_SERVER_CONFIG: AgentDevServerConfig = {
  installCommand: "bun install",
  setupCommands: [],
  devCommand: "bun run dev -- --host $HOST --port $PORT",
  services: [],
  verifyCommands: [],
  port: null,
  host: DEFAULT_HOST,
  healthPath: "/",
  previewPath: "/",
};

const STATIC_SITE_PUBLIC_EXTENSIONS = [
  ".avif",
  ".css",
  ".eot",
  ".gif",
  ".htm",
  ".html",
  ".ico",
  ".jpeg",
  ".jpg",
  ".js",
  ".json",
  ".m4a",
  ".mjs",
  ".mp3",
  ".mp4",
  ".ogg",
  ".otf",
  ".pdf",
  ".png",
  ".svg",
  ".ttf",
  ".txt",
  ".wasm",
  ".wav",
  ".webm",
  ".webmanifest",
  ".webp",
  ".woff",
  ".woff2",
  ".xml",
] as const;

const STATIC_SITE_PUBLIC_ROOT_BASENAMES = [
  "browserconfig.xml",
  "favicon.ico",
  "index.htm",
  "index.html",
  "manifest.webmanifest",
  "robots.txt",
  "site.webmanifest",
  "sitemap.xml",
] as const;

const STATIC_SITE_PUBLIC_DIRECTORIES = ["assets", "fonts", "images", "media", "public", "scripts", "static"] as const;

const STATIC_SITE_DENIED_BASENAMES = [
  "agents.md",
  "brief.md",
  "bun.lock",
  "bun.lockb",
  "claude.md",
  "credentials.json",
  "design.md",
  "package-lock.json",
  "package.json",
  "pnpm-lock.yaml",
  "secrets.json",
  "somic.runtime.json",
  "workspace-seed.json",
  "yarn.lock",
] as const;

const STATIC_SITE_DENIED_DIRECTORIES = [
  "artifacts",
  "node_modules",
  "server",
  "source",
  "src",
  "ui",
  "worker-engine",
] as const;

/**
 * Self-contained because it runs inside remote runtime workspaces where worker
 * source modules are unavailable. Each allowed request is copied through a
 * no-follow, inode-checked read into a process-owned temporary document root;
 * Bun only serves that isolated root, never the task workspace itself.
 */
const STATIC_SITE_SERVER_SCRIPT =
  `import{constants}from"node:fs";` +
  `import{mkdir,mkdtemp,open,realpath,rename,rm,stat}from"node:fs/promises";` +
  `import{dirname,extname,join,resolve,sep}from"node:path";` +
  `import{tmpdir}from"node:os";import{randomUUID}from"node:crypto";` +
  `const h=process.argv[1]||"0.0.0.0",p=Number(process.argv[2])||3000;` +
  `const sr=await realpath("."),dr=await mkdtemp(join(tmpdir(),"somic-static-"));` +
  `const ae=new Set(${JSON.stringify(STATIC_SITE_PUBLIC_EXTENSIONS)}),` +
  `pr=new Set(${JSON.stringify(STATIC_SITE_PUBLIC_ROOT_BASENAMES)}),` +
  `pd=new Set(${JSON.stringify(STATIC_SITE_PUBLIC_DIRECTORIES)}),` +
  `dn=new Set(${JSON.stringify(STATIC_SITE_DENIED_BASENAMES)}),` +
  `dd=new Set(${JSON.stringify(STATIC_SITE_DENIED_DIRECTORIES)});` +
  `function pathFor(u){let d;try{d=decodeURIComponent(new URL(u).pathname)}catch{return null}` +
  `if(!d.startsWith("/")||d.includes("\\\\")||d.includes("\\0"))return null;` +
  `if(d.endsWith("/"))d+="index.html";const a=d.slice(1).split("/");` +
  `if(a.some(v=>!v||v==="."||v===".."||v.startsWith(".")))return null;` +
  `const l=a.map(v=>v.toLowerCase()),b=l[l.length-1];` +
  `if(l.some(v=>dd.has(v))||dn.has(b)||b.startsWith(".env")||!ae.has(extname(b)))return null;` +
  `if(l.length===1?!pr.has(b):!pd.has(l[0]))return null;return a.join("/")}` +
  `async function materialize(r){const s=resolve(sr,r);if(s===sr||!s.startsWith(sr+sep))return null;let f;` +
  `try{f=await open(s,constants.O_RDONLY|(constants.O_NOFOLLOW??0));const m=await f.stat();if(!m.isFile())return null;` +
  `const c=await realpath(s);if(c===sr||!c.startsWith(sr+sep))return null;const cm=await stat(c);` +
  `if(cm.dev!==m.dev||cm.ino!==m.ino)return null;const t=resolve(dr,r);` +
  `if(t===dr||!t.startsWith(dr+sep))return null;await mkdir(dirname(t),{recursive:true});` +
  `const q=t+"."+randomUUID()+".tmp";let o;try{o=await open(q,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,384);` +
  `const b=Buffer.allocUnsafe(65536);for(;;){const{bytesRead:n}=await f.read(b,0,b.length,null);if(!n)break;` +
  `for(let w=0;w<n;){const{bytesWritten:z}=await o.write(b,w,n-w,null);if(!z)throw new Error("short write");w+=z}}` +
  `await o.sync();await o.close();o=undefined;await rename(q,t)}` +
  `finally{await o?.close().catch(()=>{});await rm(q,{force:true}).catch(()=>{})}return Bun.file(t)}catch{return null}finally{await f?.close()}}` +
  `const server=Bun.serve({hostname:h,port:p,async fetch(q){const r=pathFor(q.url);if(!r)return new Response("Not found",{status:404});` +
  `const f=await materialize(r);return f?new Response(f):new Response("Not found",{status:404})}});` +
  `for(const s of["SIGINT","SIGTERM"])process.on(s,()=>{server.stop(true);void rm(dr,{recursive:true,force:true}).finally(()=>process.exit(0))});` +
  `console.log("static server on "+h+":"+p)`;

/**
 * Static-site fallback dev command. A single-file site (index.html, no
 * package.json / dev server) has nothing to `bun install` and no dev script, so
 * the default `bun install` fails with "could not find a package.json". Serve it
 * statically instead, with guaranteed Bun (no python/`serve` dependency). Host +
 * port arrive as trailing args from the `$HOST`/`$PORT` the runner expands.
 */
export const STATIC_SITE_DEV_COMMAND = `bun -e '${STATIC_SITE_SERVER_SCRIPT}' $HOST $PORT`;

/**
 * Config for a static single-file site: nothing to install, serve statically.
 * `installCommand: false` is the sentinel that DISABLES install
 * (`normalizeOptionalCommand` maps false/"" → no install); `null`/`undefined`
 * would instead fall back to the default `bun install`.
 */
export const STATIC_SITE_DEV_SERVER_CONFIG = {
  installCommand: false,
  devCommand: STATIC_SITE_DEV_COMMAND,
};

export async function loadAgentDevServerConfig(
  cwdPath: string,
  sessionId: string,
): Promise<ResolvedAgentDevServerConfig> {
  return detectAgentDevServerConfig(hostDevServerConfigSource(cwdPath), sessionId);
}

function hostDevServerConfigSource(cwdPath: string): DevServerConfigSource {
  return {
    readText: (name) => readTextFile(join(cwdPath, name)),
    hasFile: (name) =>
      access(join(cwdPath, name)).then(
        () => true,
        () => false,
      ),
  };
}

/** Where detection reads the project's files: the host folder, or a project's Drive. */
export interface DevServerConfigSource {
  /** The file's text, or null when it is absent. */
  readText(name: string): Promise<string | null>;
  hasFile(name: string): Promise<boolean>;
}

/** Every file detection reads, so a remote source can fetch them in one command. */
export const DEV_SERVER_DETECTION_FILES = [DEV_SERVER_CONFIG_FILE, "package.json", "index.html"] as const;

/**
 * An explicit `somic.runtime.json` wins, then a runnable package.json. With
 * neither, a root index.html is a static site: serve it instead of failing
 * `bun install`. Otherwise the default config.
 */
export async function detectAgentDevServerConfig(
  source: DevServerConfigSource,
  sessionId: string,
): Promise<ResolvedAgentDevServerConfig> {
  const runtimeConfig = describesAppRuntime(parseRuntimeConfigText(await source.readText(DEV_SERVER_CONFIG_FILE)));
  const packageConfig = runtimeConfig
    ? null
    : parsePackageConfigText(await source.readText("package.json").catch(() => null));
  const staticConfig =
    runtimeConfig || packageConfig || !(await source.hasFile("index.html"))
      ? null
      : { ...STATIC_SITE_DEV_SERVER_CONFIG };
  return resolveAgentDevServerConfig(runtimeConfig ?? packageConfig ?? staticConfig ?? {}, sessionId);
}

/**
 * The detection's static-site case: no app-runtime config, no runnable
 * package.json, a root index.html. An App-tab edit of such a project keeps
 * that (no install, the static server) for every command it does not edit.
 */
export async function detectsStaticSite(source: DevServerConfigSource): Promise<boolean> {
  if (describesAppRuntime(parseRuntimeConfigText(await source.readText(DEV_SERVER_CONFIG_FILE)))) return false;
  if (parsePackageConfigText(await source.readText("package.json").catch(() => null))) return false;
  return source.hasFile("index.html");
}

/**
 * A config whose only member is the project's `ignore` list says nothing about
 * the app — a user who only wants to skip folders writes exactly that — so it
 * must not switch off package.json and static-site detection.
 */
function describesAppRuntime(raw: unknown): unknown | null {
  if (isPlainRecord(raw) && Object.keys(raw).every((key) => key === "ignore")) return null;
  return raw;
}

export function resolveAgentDevServerConfig(raw: unknown, sessionId: string): ResolvedAgentDevServerConfig {
  const parsed = parseAgentDevServerConfig(raw);
  const port = parsed.port ?? deriveDevServerPort(sessionId);
  const url = buildLocalDevServerUrl({ host: parsed.host, port, path: parsed.previewPath });
  return { ...parsed, port, url };
}

export function parseAgentDevServerConfig(raw: unknown): AgentDevServerConfig {
  const source = configSource(raw);
  return {
    installCommand: normalizeOptionalCommand(source.installCommand ?? source.install_command, "install_command"),
    setupCommands: normalizeCommandList(source.setupCommands ?? source.setup_commands, "setup_commands"),
    devCommand: normalizeRequiredCommand(
      source.devCommand ?? source.dev_command ?? source.command,
      DEFAULT_DEV_SERVER_CONFIG.devCommand,
      "dev_command",
    ),
    services: normalizeServices(source.services),
    verifyCommands: normalizeCommandList(source.verifyCommands ?? source.verify_commands, "verify_commands"),
    port: normalizePort(source.port),
    host: normalizeHost(source.host),
    healthPath: normalizePath(source.healthPath ?? source.health_path, DEFAULT_DEV_SERVER_CONFIG.healthPath),
    previewPath: normalizePath(source.previewPath ?? source.preview_path, DEFAULT_DEV_SERVER_CONFIG.previewPath),
  };
}

export function configFromPackageJson(raw: unknown): Partial<AgentDevServerConfig> | null {
  if (!raw || typeof raw !== "object") return null;
  const scripts = (raw as PackageJsonLike).scripts;
  if (!scripts || typeof scripts !== "object") return null;
  if (typeof scripts.dev === "string" && scripts.dev.trim()) {
    return {
      installCommand: DEFAULT_DEV_SERVER_CONFIG.installCommand,
      devCommand: DEFAULT_DEV_SERVER_CONFIG.devCommand,
    };
  }
  if (typeof scripts.start === "string" && scripts.start.trim()) {
    return {
      installCommand: DEFAULT_DEV_SERVER_CONFIG.installCommand,
      devCommand: "bun run start",
    };
  }
  return null;
}

export interface AgentDevServerConfigPatch {
  devCommand?: unknown;
  /** String sets the command; null disables install (persisted as `false`). */
  installCommand?: unknown;
}

export interface AgentDevServerConfigMutationOptions {
  sessionId?: string;
}

/**
 * Persist a new dev command into the workspace `somic.runtime.json`, creating
 * the file (and workspace directory) when absent. The file is the single
 * source of truth for the app runtime. A live host/Docker server reserves its
 * normalized project cwd, so a sibling session must identify that same owner
 * before it can rewrite the file.
 */
export function updateAgentDevServerDevCommand(
  cwdPath: string,
  devCommand: unknown,
  options?: AgentDevServerConfigMutationOptions,
): Promise<AgentDevServerConfig> {
  return updateAgentDevServerConfig(cwdPath, { devCommand }, options);
}

/**
 * Patch the editable app-runtime commands in the host folder's
 * `somic.runtime.json`. Validates the merged config before the
 * write-then-rename, so an invalid patch never touches the file.
 */
export async function updateAgentDevServerConfig(
  cwdPath: string,
  patch: AgentDevServerConfigPatch,
  options: AgentDevServerConfigMutationOptions = {},
): Promise<AgentDevServerConfig> {
  if (patch.devCommand === undefined && patch.installCommand === undefined) {
    throw new ValidationError("nothing to update: provide dev_command or install_command");
  }
  return writeHostRuntimeConfigPatch(cwdPath, patch, options);
}

export async function updateAgentDevServerPreviewPath(
  cwdPath: string,
  previewPath: unknown,
  options: AgentDevServerConfigMutationOptions = {},
): Promise<AgentDevServerConfig> {
  return defaultAgentDevServerCwdOwnership.withMutation(cwdPath, options.sessionId, async (runtimeCwdPath) => {
    const existing = await readRuntimeConfigForPreviewMutation(runtimeCwdPath);
    if (existing.kind === "invalid") {
      log.warn("preview path not stored because the existing runtime config is not valid JSON", {
        config_file: DEV_SERVER_CONFIG_FILE,
      });
      return parseAgentDevServerConfig(null);
    }
    if (existing.kind === "present" && !isPlainRecord(existing.raw)) {
      log.warn("preview path not stored because the existing runtime config is not a JSON object", {
        config_file: DEV_SERVER_CONFIG_FILE,
      });
      return parseAgentDevServerConfig(null);
    }
    const staticSite = await detectsStaticSite(hostDevServerConfigSource(runtimeCwdPath));
    const { text, config } = patchRuntimeConfigText(
      existing.kind === "absent" ? null : JSON.stringify(existing.raw),
      { previewPath },
      { staticSite },
    );
    await mkdir(runtimeCwdPath, { recursive: true });
    const filePath = join(runtimeCwdPath, DEV_SERVER_CONFIG_FILE);
    const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
    await writeFile(tmpPath, text, "utf-8");
    await rename(tmpPath, filePath);
    return config;
  });
}

export interface RuntimeConfigFilePatch extends AgentDevServerConfigPatch {
  previewPath?: unknown;
}

/**
 * Apply an edit to the text of `somic.runtime.json` (null when absent): the new
 * text and the config it parses to. Throws on an invalid patch or file, before
 * anything is written. Each edit deletes its camelCase alias: the parser
 * prefers `installCommand` over `install_command` (same for dev and preview),
 * so a stale alias left by an agent write would silently win over the edit.
 * On a detected static site (`detectsStaticSite`) the first edit writes the
 * static semantics it ran with, so editing only the dev command never brings
 * back the default `bun install` the site has no package.json for.
 * Only a file that does not exist yet starts with `DEFAULT_PROJECT_IGNORE`;
 * an existing file's `ignore` (or its absence) is never touched.
 */
export function patchRuntimeConfigText(
  text: string | null,
  patch: RuntimeConfigFilePatch,
  options: { staticSite?: boolean } = {},
): { text: string; config: AgentDevServerConfig } {
  const raw = parseRuntimeConfigText(text);
  const root: Record<string, unknown> =
    text === null ? { ignore: [...DEFAULT_PROJECT_IGNORE] } : isPlainRecord(raw) ? raw : {};
  const target = editableConfigTarget(root);
  if (options.staticSite && !describesAppRuntime(raw)) {
    target.install_command = STATIC_SITE_DEV_SERVER_CONFIG.installCommand;
    target.dev_command = STATIC_SITE_DEV_SERVER_CONFIG.devCommand;
  }
  if (patch.devCommand !== undefined) {
    if (typeof patch.devCommand !== "string") throw new ValidationError("dev_command must be a string");
    delete target.devCommand;
    delete target.command;
    target.dev_command = patch.devCommand;
  }
  if (patch.installCommand !== undefined) {
    if (patch.installCommand !== null && typeof patch.installCommand !== "string") {
      throw new ValidationError("install_command must be a string or null");
    }
    delete target.installCommand;
    // On disk, absent means "default install" — only `false` (or "") disables
    // it. Normalize both disable spellings to `false` so the file stays canonical.
    target.install_command =
      patch.installCommand === null || patch.installCommand === "" ? false : patch.installCommand;
  }
  if (patch.previewPath !== undefined) {
    delete target.previewPath;
    target.preview_path = normalizePath(patch.previewPath, DEFAULT_DEV_SERVER_CONFIG.previewPath);
  }
  return { text: `${JSON.stringify(root, null, 2)}\n`, config: parseAgentDevServerConfig(root) };
}

function writeHostRuntimeConfigPatch(
  cwdPath: string,
  patch: RuntimeConfigFilePatch,
  options: AgentDevServerConfigMutationOptions,
): Promise<AgentDevServerConfig> {
  return defaultAgentDevServerCwdOwnership.withMutation(cwdPath, options.sessionId, async (runtimeCwdPath) => {
    const filePath = join(runtimeCwdPath, DEV_SERVER_CONFIG_FILE);
    const staticSite = await detectsStaticSite(hostDevServerConfigSource(runtimeCwdPath));
    const { text, config } = patchRuntimeConfigText(await readTextFile(filePath), patch, { staticSite });
    await mkdir(runtimeCwdPath, { recursive: true });
    // Write-then-rename so a concurrent load never sees a half-written file.
    const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
    await writeFile(tmpPath, text, "utf-8");
    await rename(tmpPath, filePath);
    return config;
  });
}

function isPlainRecord(raw: unknown): raw is Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw);
}

/**
 * Mirror of configSource so the edit lands on the exact object the parser
 * reads: the first non-nullish of app/devServer/dev_server/runtime when it is
 * an object, otherwise the root. Array slots are replaced with objects —
 * the parser reads no fields off an array, and JSON.stringify drops
 * non-index properties assigned to one.
 */
function editableConfigTarget(root: Record<string, unknown>): Record<string, unknown> {
  for (const key of ["app", "devServer", "dev_server", "runtime"]) {
    const nested = root[key];
    if (nested == null) continue;
    if (typeof nested !== "object") return root;
    if (Array.isArray(nested)) {
      const replaced: Record<string, unknown> = {};
      root[key] = replaced;
      return replaced;
    }
    return nested as Record<string, unknown>;
  }
  return root;
}

export function deriveDevServerPort(sessionId: string, base = DEFAULT_PORT_BASE, span = DEFAULT_PORT_SPAN): number {
  let hash = 0;
  for (let i = 0; i < sessionId.length; i += 1) {
    hash = (hash * 33 + sessionId.charCodeAt(i)) >>> 0;
  }
  return base + (hash % span);
}

export function buildLocalDevServerUrl(input: { host: string; port: number; path: string }): string {
  return `http://${input.host}:${input.port}${normalizePath(input.path, "/")}`;
}

export type RuntimeIgnoreSetting =
  | { kind: "none" }
  /** `"ignore": ["tmp/cache", "*.log"]` — the entries themselves. */
  | { kind: "list"; entries: string[] }
  /** `"ignore": ".gitignore"` — a project-relative file with one entry per line. */
  | { kind: "file"; path: string };

const NO_RUNTIME_IGNORE: RuntimeIgnoreSetting = { kind: "none" };
const MAX_IGNORE_FILE_PATH_LENGTH = 255;

/**
 * The `ignore` field of `somic.runtime.json`, read from the same object as
 * every other field. Never throws and never reads another field: a malformed
 * `ignore` must not stop the app runtime, and a malformed dev command must not
 * switch the transfer rules off. Entry syntax is compiled by
 * `workspace-ignore-rules.ts`.
 */
export function parseRuntimeIgnoreSetting(configText: string): {
  setting: RuntimeIgnoreSetting;
  warnings: string[];
} {
  let raw: unknown;
  try {
    raw = JSON.parse(configText);
  } catch {
    return {
      setting: NO_RUNTIME_IGNORE,
      warnings: [`${DEV_SERVER_CONFIG_FILE} is not valid JSON, so its ignore list was not applied`],
    };
  }
  // Read beside the other fields, or at the top level when those sit in a
  // nested `app`/`runtime` object: `ignore` is about the project, not the app.
  const value = configSource(raw).ignore ?? (isPlainRecord(raw) ? raw.ignore : undefined);
  if (value == null) return { setting: NO_RUNTIME_IGNORE, warnings: [] };
  if (typeof value === "string") {
    const path = value.trim();
    if (!isSafeIgnoreFilePath(path)) {
      return {
        setting: NO_RUNTIME_IGNORE,
        warnings: [`ignore file "${value}" is not a relative path inside the project, so it was not applied`],
      };
    }
    return { setting: { kind: "file", path }, warnings: [] };
  }
  if (Array.isArray(value)) {
    const entries: string[] = [];
    const warnings: string[] = [];
    value.forEach((entry, index) => {
      if (typeof entry === "string") entries.push(entry);
      else warnings.push(`ignore[${index}] skipped: entries must be strings`);
    });
    return { setting: { kind: "list", entries }, warnings };
  }
  return {
    setting: NO_RUNTIME_IGNORE,
    warnings: ["ignore must be a list of paths or the path of a .gitignore-style file, so it was not applied"],
  };
}

function isSafeIgnoreFilePath(path: string): boolean {
  if (!path || path.length > MAX_IGNORE_FILE_PATH_LENGTH || path.startsWith("/") || path.includes("\\")) return false;
  if (!path.isWellFormed()) return false;
  const hasControlCharacter = Array.from(path).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 0x20 || codePoint === 0x7f;
  });
  if (hasControlCharacter) return false;
  return !path.split("/").some((segment) => !segment || segment === "." || segment === "..");
}

export function configSource(raw: unknown): Record<string, unknown> {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const nested = obj.app ?? obj.devServer ?? obj.dev_server ?? obj.runtime;
  if (nested && typeof nested === "object") return nested as Record<string, unknown>;
  return obj;
}

function normalizeRequiredCommand(raw: unknown, fallback: string, field: string): string {
  if (raw == null) return fallback;
  if (typeof raw !== "string") throw new ValidationError(`${field} must be a string`);
  // The bundled static server is generated from trusted constants above and is
  // intentionally self-contained for remote runtimes. Keep the user-authored
  // command ceiling unchanged rather than widening that boundary globally.
  if (raw === STATIC_SITE_DEV_COMMAND) return raw;
  return normalizeCommand(raw, field);
}

function normalizeOptionalCommand(raw: unknown, field: string): string | null {
  if (raw == null) return DEFAULT_DEV_SERVER_CONFIG.installCommand;
  if (raw === false || raw === "") return null;
  if (typeof raw !== "string") throw new ValidationError(`${field} must be a string, false, or null`);
  return normalizeCommand(raw, field);
}

function normalizeCommand(raw: string, field: string): string {
  const value = raw.trim();
  if (!value) throw new ValidationError(`${field} must be non-empty`);
  if (value.length > MAX_COMMAND_LENGTH) throw new ValidationError(`${field} must be <= ${MAX_COMMAND_LENGTH} chars`);
  if (/[\r\n\0]/.test(value)) throw new ValidationError(`${field} must be a single-line shell command`);
  if (/\bdocker\s+compose\s+down\b/.test(value)) {
    throw new ValidationError(`${field} must not use docker compose down`);
  }
  return value;
}

function normalizeServices(raw: unknown): AgentDevServerServiceConfig[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new ValidationError("services must be an array");
  return raw.map((service, index) => normalizeService(service, index));
}

function normalizeCommandList(raw: unknown, field: string): AgentDevServerCommandConfig[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new ValidationError(`${field} must be an array`);
  return raw.map((item, index) => normalizeNamedCommand(item, `${field}[${index}]`));
}

function normalizeNamedCommand(raw: unknown, field: string): AgentDevServerCommandConfig {
  if (typeof raw === "string") {
    return {
      name: `${field.replace(/\[[0-9]+\]$/, "")}-${field.match(/\[([0-9]+)\]$/)?.[1] ?? "0"}`,
      command: normalizeCommand(raw, field),
    };
  }
  if (!raw || typeof raw !== "object") throw new ValidationError(`${field} must be a command string or object`);
  const source = raw as Record<string, unknown>;
  const rawName = source.name;
  if (typeof rawName !== "string") throw new ValidationError(`${field}.name must be a string`);
  const name = rawName.trim();
  if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(name)) {
    throw new ValidationError(`${field}.name must be 1-64 letters, numbers, dots, underscores, or dashes`);
  }
  if (typeof source.command !== "string") throw new ValidationError(`${field}.command must be a string`);
  return {
    name,
    command: normalizeCommand(source.command, `${field}.command`),
  };
}

function normalizeService(raw: unknown, index: number): AgentDevServerServiceConfig {
  if (!raw || typeof raw !== "object") throw new ValidationError(`services[${index}] must be an object`);
  const source = raw as Record<string, unknown>;
  const name = normalizeServiceName(source.name, index);
  return {
    name,
    startCommand: normalizeServiceStartCommand(
      source.startCommand ?? source.start_command,
      `services[${index}].start_command`,
    ),
    readyCommand: normalizeNullableCommand(
      source.readyCommand ?? source.ready_command,
      `services[${index}].ready_command`,
    ),
    stopCommand: normalizeNullableCommand(source.stopCommand ?? source.stop_command, `services[${index}].stop_command`),
  };
}

function normalizeServiceName(raw: unknown, index: number): string {
  if (typeof raw !== "string") throw new ValidationError(`services[${index}].name must be a string`);
  const name = raw.trim();
  if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(name)) {
    throw new ValidationError(`services[${index}].name must be 1-64 letters, numbers, dots, underscores, or dashes`);
  }
  return name;
}

function normalizeNullableCommand(raw: unknown, field: string): string | null {
  if (raw == null || raw === false || raw === "") return null;
  if (typeof raw !== "string") throw new ValidationError(`${field} must be a string, false, or null`);
  return normalizeCommand(raw, field);
}

function normalizeServiceStartCommand(raw: unknown, field: string): string {
  if (typeof raw !== "string") throw new ValidationError(`${field} must be a string`);
  return normalizeCommand(raw, field);
}

function normalizePort(raw: unknown): number | null {
  if (raw == null || raw === "") return null;
  const port = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new ValidationError("port must be an integer between 1 and 65535");
  }
  return port;
}

function normalizeHost(raw: unknown): string {
  if (raw == null || raw === "") return DEFAULT_DEV_SERVER_CONFIG.host;
  if (typeof raw !== "string") throw new ValidationError("host must be a string");
  const host = raw.trim();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "0.0.0.0") {
    throw new ValidationError("host must be 127.0.0.1, localhost, or 0.0.0.0");
  }
  return host === "0.0.0.0" ? "127.0.0.1" : host;
}

function normalizePath(raw: unknown, fallback: string): string {
  if (raw == null || raw === "") return fallback;
  if (typeof raw !== "string") throw new ValidationError("path must be a string");
  const path = raw.trim();
  if (!path.startsWith("/") || path.includes("\0") || path.includes("\\") || path.split("/").includes("..")) {
    throw new ValidationError("path must be an absolute URL path");
  }
  return path.length > 1 ? path.replace(/\/+$/, "") : "/";
}

async function readTextFile(path: string): Promise<string | null> {
  return readFile(path, "utf-8").catch((err: unknown) => {
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ENOENT") return null;
    throw err;
  });
}

function parseRuntimeConfigText(text: string | null): unknown | null {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError(`${DEV_SERVER_CONFIG_FILE} must be valid JSON`);
  }
}

function parsePackageConfigText(text: string | null): Partial<AgentDevServerConfig> | null {
  if (!text) return null;
  try {
    return configFromPackageJson(JSON.parse(text));
  } catch {
    return null;
  }
}

type PreviewMutationRuntimeConfig = { kind: "absent" } | { kind: "invalid" } | { kind: "present"; raw: unknown };

async function readRuntimeConfigForPreviewMutation(cwdPath: string): Promise<PreviewMutationRuntimeConfig> {
  const text = await readFile(join(cwdPath, DEV_SERVER_CONFIG_FILE), "utf-8").catch((err: unknown) => {
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ENOENT") return null;
    throw err;
  });
  if (text === null) return { kind: "absent" };
  try {
    return { kind: "present", raw: JSON.parse(text) };
  } catch {
    return { kind: "invalid" };
  }
}
