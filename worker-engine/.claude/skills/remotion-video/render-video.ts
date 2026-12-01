import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { REMOTION_VIDEO_WORKSPACE_APPS_ENV, REMOTION_VIDEO_WORKSPACE_APPS_FILE } from "./workspace-apps-contract.ts";

export { REMOTION_VIDEO_WORKSPACE_APPS_ENV, REMOTION_VIDEO_WORKSPACE_APPS_FILE } from "./workspace-apps-contract.ts";

export const REMOTION_VIDEO_APP_SLUG = "video-studio";
export const REMOTION_VIDEO_APP_DISPLAY_NAME = "Video Studio";
export const REMOTION_VIDEO_APP_URL = "/apps/video-studio";
export const REMOTION_VIDEO_RECEIPTS_FILE = "remotion/render-receipts.jsonl";
export const REMOTION_VIDEO_TEMPLATE_DIR = "template";
export const REMOTION_PROJECT_DIR = "remotion";
export const REMOTION_ENTRY_POINT = "src/Root.tsx";
export const RENDER_VIDEO_USAGE =
  "Usage: render-video.ts <doctor|init|render|still> [--composition Demo] [--frame 42] [--out videos/demo.mp4 | images/frame.png]; example: still --composition Demo --frame 42 --out images/frame.png";
// remotionb is the Bun entrypoint of @remotion/cli - sandboxes ship
// no node, and a real macOS render verified remotionb produces the same mp4.
export const REMOTION_RENDER_COMMAND = "remotionb";
export const MAX_OUTPUT_BYTES = 45 * 1024 * 1024;

// Pre-baked Vercel snapshot toolchain. This wrapper runs
// standalone inside sandboxes (mirrored into .claude/.codex/.opencode skill
// trees), so it cannot import `src/sandbox/image/manifest.ts` - these paths
// MUST stay equal to SANDBOX_REMOTION_TEMPLATE_DIR /
// SANDBOX_REMOTION_CHROME_EXECUTABLE there; the test suite asserts equality
// so drift breaks tests instead of silently rendering nothing.
export const PREBAKED_REMOTION_TEMPLATE_DIR = "/opt/somic-remotion/template";
export const PREBAKED_REMOTION_TEMPLATE_NODE_MODULES = join(PREBAKED_REMOTION_TEMPLATE_DIR, "node_modules");
// Layout verified against @remotion/renderer 4.0.484 BrowserFetcher: downloads
// land in node_modules/.remotion/chrome-headless-shell/<platform>/
// chrome-headless-shell-<platform>/, and on Amazon Linux 2023 (the Vercel
// snapshot OS) the binary is named `headless_shell`, not `chrome-headless-shell`.
export const PREBAKED_REMOTION_CHROME_EXECUTABLE = join(
  PREBAKED_REMOTION_TEMPLATE_NODE_MODULES,
  ".remotion/chrome-headless-shell/linux64/chrome-headless-shell-linux64/headless_shell",
);
export const VERCEL_TOOLCHAIN_MISSING_MESSAGE =
  "This isolated runtime predates Video Studio support - a sandbox snapshot rebuild is required before Remotion can render here. Report this limitation to the user.";

// Chrome Headless Shell shared libraries for Ubuntu 24.04 (droplet image is
// ubuntu-24-04-x64), verified against
// remotion.dev/docs/miscellaneous/linux-dependencies on 2026-07-03.
export const DROPLET_CHROME_APT_PACKAGES = [
  "libnss3",
  "libdbus-1-3",
  "libatk1.0-0",
  "libasound2t64",
  "libxrandr2",
  "libxkbcommon-dev",
  "libxfixes3",
  "libxcomposite1",
  "libxdamage1",
  "libgbm-dev",
  "libcups2",
  "libcairo2",
  "libpango-1.0-0",
  "libatk-bridge2.0-0",
] as const;
export const DROPLET_CHROME_PROVISION_OPERATION = {
  kind: "install",
  packages: DROPLET_CHROME_APT_PACKAGES,
} as const;
export const DROPLET_CHROME_SELF_HEAL_INSTRUCTION = `Call app_runtime_provision with {"operation":${JSON.stringify(DROPLET_CHROME_PROVISION_OPERATION)}}.`;
export const CHROME_LAUNCH_REMEDIATION_HINT = `Chrome failed to launch. Run \`render-video.ts doctor\` for toolchain diagnostics. On a broker-ready DigitalOcean droplet, install the missing Chrome shared libraries through the typed runtime broker: ${DROPLET_CHROME_SELF_HEAL_INSTRUCTION}. If app_runtime_provision is unavailable, report the limitation to the user instead; never attempt privilege escalation.`;
export const CHROME_RESOLUTION_REMOTION_MANAGED = "remotion-managed download";
export const REMOTION_RENDER_ENV_KEYS = [
  "BUN_INSTALL",
  "CHROME_EXECUTABLE",
  "CI",
  "FORCE_COLOR",
  "HOME",
  "LANG",
  "LC_ALL",
  "NO_COLOR",
  "PATH",
  "PLAYWRIGHT_BROWSERS_PATH",
  "REMOTION_BROWSER_EXECUTABLE",
  "REMOTION_PUBLIC_LICENSE_KEY",
  "TEMP",
  "TMP",
  "TMPDIR",
  "XDG_CACHE_HOME",
] as const;

export type RuntimeProfile = "vercel" | "droplet" | "host";

export interface RuntimeGuard {
  profile: RuntimeProfile;
  concurrency: string;
  maxFrames: number;
  renderTimeoutMs: number;
  frameTimeoutMs: number;
  offthreadVideoCacheSizeBytes: number;
  gl: "swangle";
}

export const RUNTIME_GUARDS: Record<RuntimeProfile, RuntimeGuard> = {
  vercel: {
    profile: "vercel",
    concurrency: "1",
    maxFrames: 1800,
    renderTimeoutMs: 10 * 60 * 1000,
    frameTimeoutMs: 30_000,
    offthreadVideoCacheSizeBytes: 512 * 1024 * 1024,
    gl: "swangle",
  },
  droplet: {
    profile: "droplet",
    concurrency: "50%",
    maxFrames: 9000,
    renderTimeoutMs: 30 * 60 * 1000,
    frameTimeoutMs: 30_000,
    offthreadVideoCacheSizeBytes: 1024 * 1024 * 1024,
    gl: "swangle",
  },
  host: {
    profile: "host",
    concurrency: "50%",
    maxFrames: 9000,
    renderTimeoutMs: 30 * 60 * 1000,
    frameTimeoutMs: 30_000,
    offthreadVideoCacheSizeBytes: 1024 * 1024 * 1024,
    gl: "swangle",
  },
};

interface CliOptions {
  command: "doctor" | "init" | "render" | "still";
  composition?: string;
  frame?: string;
  out?: string;
  props?: string;
  profile?: RuntimeProfile;
  cwd: string;
}

export interface GateCheckResult {
  ok: boolean;
  message?: string;
  apps?: string[];
}

export interface RenderPlan {
  cwd: string;
  projectDir: string;
  composition: string;
  outputPath: string;
  outputRelativePath: string;
  propsPath?: string;
  guard: RuntimeGuard;
  args: string[];
}

export interface StillPlan {
  cwd: string;
  projectDir: string;
  composition: string;
  frame: number;
  outputPath: string;
  outputRelativePath: string;
  guard: RuntimeGuard;
  args: string[];
}

export function parseArgs(argv: readonly string[], cwd = process.cwd()): CliOptions {
  const [command, ...rest] = argv;
  if (command !== "doctor" && command !== "init" && command !== "render" && command !== "still") {
    throw new Error(RENDER_VIDEO_USAGE);
  }
  const options: CliOptions = { command, cwd };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const next = rest[i + 1];
    if (arg === "--composition" && next) {
      options.composition = next;
      i += 1;
    } else if (arg === "--out" && next) {
      options.out = next;
      i += 1;
    } else if (arg === "--frame" && next) {
      options.frame = next;
      i += 1;
    } else if (arg === "--props" && next) {
      options.props = next;
      i += 1;
    } else if (arg === "--profile" && isRuntimeProfile(next)) {
      options.profile = next;
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg ?? ""}`);
    }
  }
  return options;
}

export function buildRenderEnv(source: NodeJS.ProcessEnv = process.env, tempDir?: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of REMOTION_RENDER_ENV_KEYS) {
    const value = source[key];
    if (value) env[key] = value;
  }
  if (tempDir) {
    env.TMP = tempDir;
    env.TMPDIR = tempDir;
    env.TEMP = tempDir;
  }
  return env;
}

export async function checkWorkspaceAppGate(cwd: string): Promise<GateCheckResult> {
  const configuredPath = process.env[REMOTION_VIDEO_WORKSPACE_APPS_ENV];
  const path =
    configuredPath && isAbsolute(configuredPath) ? configuredPath : join(cwd, REMOTION_VIDEO_WORKSPACE_APPS_FILE);
  let raw: string;
  try {
    raw = await readFile(path, "utf-8");
  } catch {
    return gateRefusal();
  }
  try {
    const parsed = JSON.parse(raw) as { apps?: unknown };
    if (!Array.isArray(parsed.apps)) return gateRefusal();
    const apps = parsed.apps.filter((app): app is string => typeof app === "string");
    return apps.includes(REMOTION_VIDEO_APP_SLUG) ? { ok: true, apps } : gateRefusal();
  } catch {
    return gateRefusal();
  }
}

export function validateCompositionId(value: string | undefined): string {
  const composition = value ?? "Demo";
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(composition)) {
    throw new Error("Composition id must be 1-80 letters, numbers, dashes, or underscores.");
  }
  return composition;
}

export function resolveOutputPath(
  cwd: string,
  out: string | undefined,
  now = new Date(),
): {
  outputPath: string;
  outputRelativePath: string;
} {
  return resolveWorkspaceOutputPath(
    cwd,
    out ?? `videos/vid-${timestamp(now)}-${Math.random().toString(36).slice(2, 8)}.mp4`,
    ".mp4",
  );
}

export function resolveStillOutputPath(
  cwd: string,
  out: string | undefined,
  now = new Date(),
): {
  outputPath: string;
  outputRelativePath: string;
} {
  return resolveWorkspaceOutputPath(
    cwd,
    out ?? `images/still-${timestamp(now)}-${Math.random().toString(36).slice(2, 8)}.png`,
    ".png",
  );
}

function resolveWorkspaceOutputPath(
  cwd: string,
  rel: string,
  extension: ".mp4" | ".png",
): {
  outputPath: string;
  outputRelativePath: string;
} {
  if (isAbsolute(rel)) throw new Error("Output path must be relative to the workspace.");
  if (!rel.endsWith(extension)) throw new Error(`Output path must end in ${extension}.`);
  const outputPath = resolve(cwd, rel);
  const relativePath = relative(cwd, outputPath);
  if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
    throw new Error("Output path must stay inside the workspace.");
  }
  return { outputPath, outputRelativePath: relativePath };
}

export function validateStillFrame(value: string | undefined): number {
  if (!value || !/^\d+$/.test(value)) {
    throw new Error("--frame must be a non-negative integer.");
  }
  const frame = Number(value);
  if (!Number.isSafeInteger(frame)) {
    throw new Error("--frame must be a non-negative integer.");
  }
  return frame;
}

export async function detectRuntimeProfile(osReleasePath = "/etc/os-release"): Promise<RuntimeProfile> {
  try {
    const raw = await readFile(osReleasePath, "utf-8");
    const text = raw.toLowerCase();
    if (text.includes("amazon linux") && text.includes("2023")) return "vercel";
    if (text.includes("ubuntu") || text.includes("debian")) return "droplet";
  } catch {
    // Local macOS or minimal test environments fall through to host.
  }
  return "host";
}

export async function buildRenderPlan(options: CliOptions): Promise<RenderPlan> {
  const composition = validateCompositionId(options.composition);
  const { outputPath, outputRelativePath } = resolveOutputPath(options.cwd, options.out);
  const profile = options.profile ?? (await detectRuntimeProfile());
  const guard = RUNTIME_GUARDS[profile];
  const projectDir = join(options.cwd, REMOTION_PROJECT_DIR);
  const args = [
    REMOTION_RENDER_COMMAND,
    "render",
    REMOTION_ENTRY_POINT,
    composition,
    outputPath,
    "--concurrency",
    guard.concurrency,
    "--gl",
    guard.gl,
    "--timeout",
    String(guard.frameTimeoutMs),
    "--offthreadvideo-cache-size-in-bytes",
    String(guard.offthreadVideoCacheSizeBytes),
    "--overwrite",
  ];
  let propsPath: string | undefined;
  if (options.props) {
    propsPath = await writePropsFile(options.cwd, options.props);
    args.push("--props", propsPath);
  }
  return { cwd: options.cwd, projectDir, composition, outputPath, outputRelativePath, propsPath, guard, args };
}

export async function buildStillPlan(options: CliOptions): Promise<StillPlan> {
  const composition = validateCompositionId(options.composition);
  const frame = validateStillFrame(options.frame);
  const { outputPath, outputRelativePath } = resolveStillOutputPath(options.cwd, options.out);
  const profile = options.profile ?? (await detectRuntimeProfile());
  const guard = RUNTIME_GUARDS[profile];
  const projectDir = join(options.cwd, REMOTION_PROJECT_DIR);
  const args = [
    REMOTION_RENDER_COMMAND,
    "still",
    REMOTION_ENTRY_POINT,
    composition,
    outputPath,
    "--frame",
    String(frame),
    "--concurrency",
    guard.concurrency,
    "--gl",
    guard.gl,
    "--timeout",
    String(guard.frameTimeoutMs),
    "--overwrite",
  ];
  return { cwd: options.cwd, projectDir, composition, frame, outputPath, outputRelativePath, guard, args };
}

export async function initRemotionProject(cwd: string): Promise<{ projectDir: string }> {
  const projectDir = join(cwd, REMOTION_PROJECT_DIR);
  const templateDir = join(dirname(new URL(import.meta.url).pathname), REMOTION_VIDEO_TEMPLATE_DIR);
  await mkdir(projectDir, { recursive: true });
  await cp(templateDir, projectDir, { recursive: true, force: false, errorOnExist: false });
  await mkdir(join(projectDir, "public"), { recursive: true });
  await mkdir(join(cwd, "videos"), { recursive: true });
  return { projectDir };
}

export interface EnsureDependenciesOptions {
  prebakedNodeModules?: string;
  installer?: (projectDir: string) => Promise<void>;
}

export async function ensureDependencies(
  projectDir: string,
  profile: RuntimeProfile,
  options: EnsureDependenciesOptions = {},
): Promise<void> {
  const prebakedNodeModules = options.prebakedNodeModules ?? PREBAKED_REMOTION_TEMPLATE_NODE_MODULES;
  const installer =
    options.installer ??
    ((dir: string) =>
      withRenderTempDirectory(dir, (tempDir) =>
        runProcess("bun", ["install"], {
          cwd: dir,
          timeoutMs: 5 * 60 * 1000,
          env: buildRenderEnv(process.env, tempDir),
        }),
      ));
  if (await pathExists(join(projectDir, "node_modules"))) return;
  if (await pathExists(prebakedNodeModules)) {
    // Symlink, never copy: the workspace pull bridge lists `find -type f` and
    // does not traverse symlinks, so the pre-baked tree stays sandbox-local.
    await symlink(prebakedNodeModules, join(projectDir, "node_modules"), "dir");
    return;
  }
  if (profile === "vercel") {
    // Vercel sandboxes have no egress beyond the host proxy - bun install
    // cannot work; only a snapshot with the pre-baked template can.
    throw new Error(VERCEL_TOOLCHAIN_MISSING_MESSAGE);
  }
  await installer(projectDir);
}

export async function buildRenderEnvWithBrowser(
  source: NodeJS.ProcessEnv = process.env,
  prebakedChrome = PREBAKED_REMOTION_CHROME_EXECUTABLE,
  tempDir?: string,
): Promise<Record<string, string>> {
  const env = buildRenderEnv(source, tempDir);
  if (!env.REMOTION_BROWSER_EXECUTABLE && !env.CHROME_EXECUTABLE && (await pathExists(prebakedChrome))) {
    env.REMOTION_BROWSER_EXECUTABLE = prebakedChrome;
  }
  return env;
}

export function decorateRenderError(message: string): string {
  return CHROME_LAUNCH_ERROR_PATTERN.test(message) ? `${message}\n${CHROME_LAUNCH_REMEDIATION_HINT}` : message;
}

const CHROME_LAUNCH_ERROR_PATTERN =
  /error while loading shared libraries|failed to launch (the )?browser|browser process|chrome-headless-shell/i;

export interface DoctorReportOptions {
  profile?: RuntimeProfile;
  env?: NodeJS.ProcessEnv;
  prebakedNodeModules?: string;
  prebakedChrome?: string;
}

export interface DoctorReport {
  ok: boolean;
  app_slug: string;
  gate_file: string;
  message: string | null;
  toolchain: {
    profile: RuntimeProfile;
    prebaked_template_present: boolean;
    chrome_executable: string;
    brokered_provisioning_required: boolean;
  };
}

export async function buildDoctorReport(cwd: string, options: DoctorReportOptions = {}): Promise<DoctorReport> {
  const gate = await checkWorkspaceAppGate(cwd);
  const profile = options.profile ?? (await detectRuntimeProfile());
  const env = options.env ?? process.env;
  const prebakedNodeModules = options.prebakedNodeModules ?? PREBAKED_REMOTION_TEMPLATE_NODE_MODULES;
  const prebakedChrome = options.prebakedChrome ?? PREBAKED_REMOTION_CHROME_EXECUTABLE;
  const explicitChrome = env.REMOTION_BROWSER_EXECUTABLE || env.CHROME_EXECUTABLE;
  const chromeExecutable =
    explicitChrome ?? ((await pathExists(prebakedChrome)) ? prebakedChrome : CHROME_RESOLUTION_REMOTION_MANAGED);
  return {
    ok: gate.ok,
    app_slug: REMOTION_VIDEO_APP_SLUG,
    gate_file: REMOTION_VIDEO_WORKSPACE_APPS_FILE,
    message: gate.message ?? null,
    toolchain: {
      profile,
      prebaked_template_present: await pathExists(prebakedNodeModules),
      chrome_executable: chromeExecutable,
      brokered_provisioning_required: profile === "droplet",
    },
  };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export async function scanForRemoteAssetUrls(projectDir: string): Promise<string[]> {
  const srcDir = join(projectDir, "src");
  const files = await listFiles(srcDir);
  const hits: string[] = [];
  for (const file of files) {
    const raw = await readFile(file, "utf-8");
    if (/https?:\/\//.test(raw)) hits.push(relative(projectDir, file));
  }
  return hits;
}

export async function runRender(options: CliOptions): Promise<Record<string, unknown>> {
  const gate = await checkWorkspaceAppGate(options.cwd);
  if (!gate.ok) throw new Error(gate.message);
  await initRemotionProject(options.cwd);
  const plan = await buildRenderPlan(options);
  const remoteAssetFiles = await scanForRemoteAssetUrls(plan.projectDir);
  if (remoteAssetFiles.length > 0) {
    throw new Error(`Remote asset URLs are not allowed in Remotion compositions: ${remoteAssetFiles.join(", ")}`);
  }
  await ensureDependencies(plan.projectDir, plan.guard.profile);
  const started = Date.now();
  await mkdir(dirname(plan.outputPath), { recursive: true });
  try {
    await withRenderTempDirectory(plan.projectDir, async (tempDir) => {
      const renderEnv = await buildRenderEnvWithBrowser(process.env, PREBAKED_REMOTION_CHROME_EXECUTABLE, tempDir);
      await runProcess("bunx", plan.args, {
        cwd: plan.projectDir,
        timeoutMs: plan.guard.renderTimeoutMs,
        env: renderEnv,
        captureStderrTail: true,
      });
    });
  } catch (err) {
    throw new Error(decorateRenderError(err instanceof Error ? err.message : String(err)));
  }
  const size = (await stat(plan.outputPath)).size;
  if (size > MAX_OUTPUT_BYTES) {
    await rm(plan.outputPath, { force: true });
    throw new Error(`Rendered video exceeded ${MAX_OUTPUT_BYTES} bytes and was deleted before workspace sync.`);
  }
  const receipt = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    app_slug: REMOTION_VIDEO_APP_SLUG,
    composition_id: plan.composition,
    output_path: plan.outputRelativePath,
    bytes: size,
    profile: plan.guard.profile,
    wall_clock_ms: Date.now() - started,
    created_at: new Date().toISOString(),
    failed: false,
  };
  await appendReceipt(options.cwd, receipt);
  return {
    ok: true,
    app_slug: REMOTION_VIDEO_APP_SLUG,
    composition_id: plan.composition,
    output_path: plan.outputRelativePath,
    bytes: size,
    profile: plan.guard.profile,
    wall_clock_ms: receipt.wall_clock_ms,
  };
}

export async function runStill(options: CliOptions): Promise<Record<string, unknown>> {
  const gate = await checkWorkspaceAppGate(options.cwd);
  if (!gate.ok) throw new Error(gate.message);
  await initRemotionProject(options.cwd);
  const plan = await buildStillPlan(options);
  const remoteAssetFiles = await scanForRemoteAssetUrls(plan.projectDir);
  if (remoteAssetFiles.length > 0) {
    throw new Error(`Remote asset URLs are not allowed in Remotion compositions: ${remoteAssetFiles.join(", ")}`);
  }
  await ensureDependencies(plan.projectDir, plan.guard.profile);
  const started = Date.now();
  await mkdir(dirname(plan.outputPath), { recursive: true });
  try {
    await withRenderTempDirectory(plan.projectDir, async (tempDir) => {
      const renderEnv = await buildRenderEnvWithBrowser(process.env, PREBAKED_REMOTION_CHROME_EXECUTABLE, tempDir);
      await runProcess("bunx", plan.args, {
        cwd: plan.projectDir,
        timeoutMs: plan.guard.renderTimeoutMs,
        env: renderEnv,
        captureStderrTail: true,
      });
    });
  } catch (err) {
    throw new Error(decorateRenderError(err instanceof Error ? err.message : String(err)));
  }
  const size = (await stat(plan.outputPath)).size;
  return {
    ok: true,
    app_slug: REMOTION_VIDEO_APP_SLUG,
    composition_id: plan.composition,
    frame: plan.frame,
    output_path: plan.outputRelativePath,
    bytes: size,
    profile: plan.guard.profile,
    wall_clock_ms: Date.now() - started,
  };
}

async function appendReceipt(cwd: string, receipt: Record<string, unknown>): Promise<void> {
  const path = join(cwd, REMOTION_VIDEO_RECEIPTS_FILE);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(receipt)}\n`, { flag: "a" });
}

async function writePropsFile(cwd: string, raw: string): Promise<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("--props must be valid JSON.");
  }
  const path = join(cwd, ".somic/remotion-props.json");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(parsed)}\n`, "utf-8");
  return path;
}

async function listFiles(root: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(root, entry);
    const info = await stat(path);
    if (info.isDirectory()) files.push(...(await listFiles(path)));
    else if (info.isFile()) files.push(path);
  }
  return files;
}

async function withRenderTempDirectory<T>(projectDir: string, run: (tempDir: string) => Promise<T>): Promise<T> {
  const tempDir = await mkdtemp(join(projectDir, ".tmp-render-"));
  try {
    return await run(tempDir);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

const STDERR_TAIL_CHARS = 4096;

async function runProcess(
  command: string,
  args: readonly string[],
  options: { cwd: string; timeoutMs: number; env?: Record<string, string>; captureStderrTail?: boolean },
): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      stdio: ["ignore", "inherit", options.captureStderrTail ? "pipe" : "inherit"],
      env: options.env ?? buildRenderEnv(),
    });
    // Keep the tail of stderr (still echoed live) so failures can be matched
    // against known chrome-launch signatures and decorated with remediation.
    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      stderrTail = (stderrTail + chunk.toString("utf-8")).slice(-STDERR_TAIL_CHARS);
    });
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      reject(new Error(`${command} timed out after ${options.timeoutMs}ms`));
    }, options.timeoutMs);
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolvePromise();
      else {
        const tail = stderrTail.trim();
        reject(new Error(`${command} exited with ${signal ?? code}${tail ? `\n${tail}` : ""}`));
      }
    });
  });
}

function gateRefusal(): GateCheckResult {
  return {
    ok: false,
    message: `The ${REMOTION_VIDEO_APP_DISPLAY_NAME} app is not enabled for this scope - ask the user to install/enable it at ${REMOTION_VIDEO_APP_URL}.`,
  };
}

function timestamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:.TZ]/g, "")
    .slice(0, 14);
}

function isRuntimeProfile(value: string | undefined): value is RuntimeProfile {
  return value === "vercel" || value === "droplet" || value === "host";
}

async function main() {
  const options = parseArgs(Bun.argv.slice(2));
  if (options.command === "doctor") {
    const report = await buildDoctorReport(options.cwd, { profile: options.profile });
    console.log(JSON.stringify(report));
    if (!report.ok) process.exit(2);
    return;
  }
  if (options.command === "init") {
    const gate = await checkWorkspaceAppGate(options.cwd);
    if (!gate.ok) throw new Error(gate.message);
    console.log(JSON.stringify({ ok: true, ...(await initRemotionProject(options.cwd)) }));
    return;
  }
  if (options.command === "still") {
    console.log(JSON.stringify(await runStill(options)));
    return;
  }
  console.log(JSON.stringify(await runRender(options)));
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  });
}
