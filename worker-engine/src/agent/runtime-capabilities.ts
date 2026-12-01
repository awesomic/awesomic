import { createHash } from "node:crypto";
import { parseFilesystemConfinementReadiness } from "@/runtime/filesystem-confinement-readiness.ts";
import { isRunnerRuntimeProvider, type RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import { createLogger } from "@/shared/logger.ts";
import {
  digitalOceanRuntimeCapabilityDigest,
  GITHUB_CLI_MISSING_GUIDANCE,
  vercelRuntimeCapabilityDigest,
} from "./runtime-capability-digests.ts";

export type RuntimeCapabilityStatus = "available" | "missing" | "degraded" | "unsupported" | "timeout" | "unknown";

export interface RuntimeCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface RuntimeCapabilityRunner {
  run(args: readonly string[], options?: { timeoutMs?: number }): Promise<RuntimeCommandResult>;
}

export interface RuntimeCapabilityProbe {
  status: RuntimeCapabilityStatus;
  version?: string;
  guidance?: string;
}

const COMMAND_PROBES = [
  {
    name: "rg",
    args: ["rg", "--version"],
    parse: (text: string) => parseVersion(text, /\bripgrep\s+([0-9][A-Za-z0-9._+-]*)/, "ripgrep"),
  },
  {
    name: "node",
    args: ["node", "--version"],
    parse: (text: string) => parseVersion(text, /\b(v[0-9][A-Za-z0-9._+-]*)/, "node"),
    missingGuidance: "Do not call node or npm; use Bun-native commands instead.",
  },
  {
    name: "bun",
    args: ["bun", "--version"],
    parse: (text: string) => parseVersion(text, /^([0-9][A-Za-z0-9._+-]*)/m, "bun"),
  },
  {
    name: "python3",
    args: ["python3", "--version"],
    parse: (text: string) => parseVersion(text, /\bPython\s+([0-9][A-Za-z0-9._+-]*)/, "Python"),
  },
  {
    name: "pip3",
    args: ["pip3", "--version"],
    parse: (text: string) => parseVersion(text, /\bpip\s+([0-9][A-Za-z0-9._+-]*)/, "pip"),
    missingGuidance:
      "Do not install Python packages at runtime; ask for preinstalled capabilities or use Bun when possible.",
  },
  {
    name: "curl",
    args: ["curl", "--version"],
    parse: (text: string) => parseVersion(text, /\bcurl\s+([0-9][A-Za-z0-9._+-]*)/, "curl"),
  },
  {
    name: "zip",
    args: ["zip", "-v"],
    parse: (text: string) => parseVersion(text, /\bZip\s+([0-9][A-Za-z0-9._+-]*)/i, "zip"),
  },
  {
    name: "ffmpeg",
    args: ["ffmpeg", "-version"],
    parse: (text: string) => parseVersion(text, /\bffmpeg version\s+([0-9][A-Za-z0-9._+-]*)/i, "ffmpeg"),
  },
  {
    name: "git",
    args: ["git", "--version"],
    parse: (text: string) => parseVersion(text, /\bgit version\s+([0-9][A-Za-z0-9._+-]*)/i, "git"),
    missingGuidance: "Do not run git commands; clone, commit, and push are unavailable on this runtime.",
  },
  {
    name: "jq",
    args: ["jq", "--version"],
    parse: (text: string) => parseVersion(text, /\bjq-([0-9][A-Za-z0-9._+-]*)/, "jq"),
  },
  {
    name: "bc",
    args: ["bc", "--version"],
    parse: (text: string) => parseVersion(text, /\bbc\s+([0-9][A-Za-z0-9._+-]*)/, "bc"),
  },
  {
    name: "rsync",
    args: ["rsync", "--version"],
    parse: (text: string) => parseVersion(text, /\brsync\s+version\s+([0-9][A-Za-z0-9._+-]*)/, "rsync"),
  },
  {
    name: "psql",
    args: ["psql", "--version"],
    parse: (text: string) => parseVersion(text, /\bpsql \(PostgreSQL\)\s+([0-9][A-Za-z0-9._+-]*)/, "psql"),
  },
  {
    // `ss -V` prints "ss utility, iproute2-6.10.0" (older releases: "iproute2-ss200127").
    name: "ss",
    args: ["ss", "--version"],
    parse: (text: string) => parseVersion(text, /\biproute2-(?:ss)?([0-9][A-Za-z0-9._+-]*)/, "iproute2"),
  },
  {
    name: "gh",
    args: ["gh", "--version"],
    parse: (text: string) => parseVersion(text, /\bgh version\s+([0-9][A-Za-z0-9._+-]*)/, "gh"),
    missingGuidance: GITHUB_CLI_MISSING_GUIDANCE,
  },
] as const;

const PDF_TOOLS = ["pdfinfo", "pdftotext", "pdftoppm"] as const;
/** Python modules the preflight imports. The Vercel snapshot smoke runs the same import. */
const PYTHON_MODULE_PROBES = [
  { name: "pil", module: "PIL", label: "Pillow", use: "Python image processing" },
  { name: "numpy", module: "numpy", label: "NumPy", use: "Python numeric arrays" },
  { name: "scipy", module: "scipy", label: "SciPy", use: "Python scientific computing" },
  { name: "cv2", module: "cv2", label: "OpenCV", use: "Python computer vision" },
  { name: "fonttools", module: "fontTools", label: "fontTools", use: "Python font file processing" },
  { name: "openpyxl", module: "openpyxl", label: "openpyxl", use: "Python Excel .xlsx files" },
  { name: "pypdf", module: "pypdf", label: "pypdf", use: "Python PDF reading and editing" },
  { name: "cairosvg", module: "cairosvg", label: "CairoSVG", use: "Python SVG rendering" },
  { name: "yaml", module: "yaml", label: "PyYAML", use: "Python YAML parsing" },
] as const;
const DEFAULT_TIMEOUT_MS = 800;
const DEFAULT_CHROMIUM_CANDIDATES = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"] as const;
const MAX_CAPTURED_OUTPUT_BYTES = 16 * 1024;

type RuntimeCommandName = (typeof COMMAND_PROBES)[number]["name"];
type PdfToolName = (typeof PDF_TOOLS)[number];
type PythonModuleProbe = (typeof PYTHON_MODULE_PROBES)[number];

export interface RuntimeCapabilityReport {
  commands: Record<RuntimeCommandName, RuntimeCapabilityProbe>;
  python: Record<PythonModuleProbe["name"], RuntimeCapabilityProbe>;
  pdf: Record<PdfToolName, RuntimeCapabilityProbe> & {
    magickPdfDelegate: RuntimeCapabilityProbe;
  };
  browser: {
    chromium: RuntimeCapabilityProbe;
  };
  fonts: RuntimeCapabilityProbe & {
    families?: string[];
  };
}

export interface DetectRuntimeCapabilitiesOptions {
  runner?: RuntimeCapabilityRunner;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  chromiumCandidates?: readonly string[];
  profile?: RuntimeBackendKind | "worker";
  bootstrapVersion?: string | null;
  runnerVersion?: string | null;
  filesystemConfinementReadiness?: unknown;
}

type RuntimeCapabilityCacheKey = `${RuntimeBackendKind | "worker"}:${string}`;

const cachedRuntimeCapabilityPrompts = new Map<RuntimeCapabilityCacheKey, Promise<string>>();

const capabilityLog = createLogger("runtime-capabilities");

export const RUNTIME_CAPABILITY_PROMPT_DIGEST_OPTION = "runtime_capability_prompt_digest";

export function runtimeCapabilityPromptDigest(prompt: string): string {
  return createHash("sha256").update(prompt).digest("hex");
}

export async function getRuntimeCapabilityPrompt(options: DetectRuntimeCapabilitiesOptions = {}): Promise<string> {
  const key = runtimeCapabilityCacheKey(options);
  let cached = cachedRuntimeCapabilityPrompts.get(key);
  if (!cached) {
    cached = resolveRuntimeCapabilityPromptForProfile(options);
    cachedRuntimeCapabilityPrompts.set(key, cached);
  }
  return cached;
}

/** The turn's runtime capability report; a failed preflight yields a conservative fallback, never a failed turn. */
export async function resolveRuntimeCapabilityPrompt(
  sessionId: string,
  taskId: string,
  profile: RuntimeBackendKind,
  bootstrapVersion?: string | null,
  runnerVersion?: string | null,
  filesystemConfinementReadiness?: unknown,
): Promise<string> {
  try {
    return await getRuntimeCapabilityPrompt({
      profile: profile === "host" ? "worker" : profile,
      bootstrapVersion,
      runnerVersion,
      filesystemConfinementReadiness,
    });
  } catch (err) {
    capabilityLog.warn("runtime capability preflight failed", {
      session_id: sessionId,
      task_id: taskId,
      error: err instanceof Error ? err.name : "unknown",
    });
    return [
      "Runtime capabilities (worker preflight):",
      "- Preflight failed before the turn. Treat optional binaries and PDF/browser/font capabilities as unavailable unless the user supplies a proven path.",
      "- Do not call node, npm, pip, Python image/PDF libraries, Poppler, ImageMagick, Chromium, or ffmpeg unless a later explicit probe proves availability.",
    ].join("\n");
  }
}

export function combineRuntimeCapabilityPrompts(...prompts: readonly string[]): string {
  return prompts
    .map((prompt) => prompt.trim())
    .filter(Boolean)
    .join("\n\n");
}

export function clearRuntimeCapabilityCacheForTests(): void {
  cachedRuntimeCapabilityPrompts.clear();
}

function runtimeCapabilityCacheKey(options: DetectRuntimeCapabilitiesOptions): RuntimeCapabilityCacheKey {
  const profile = options.profile ?? "worker";
  if (!isRunnerRuntimeProvider(profile)) return `${profile}:default`;
  let readinessKey = "unavailable";
  try {
    readinessKey = parseFilesystemConfinementReadiness(options.filesystemConfinementReadiness).executable_sha256;
  } catch {
    readinessKey = "unavailable";
  }
  return `${profile}:${options.bootstrapVersion ?? "unknown"}:${options.runnerVersion ?? "unknown"}:${readinessKey}`;
}

async function resolveRuntimeCapabilityPromptForProfile(options: DetectRuntimeCapabilitiesOptions): Promise<string> {
  if (options.profile === "vercel") {
    return formatRuntimeCapabilityReport(vercelRuntimeCapabilityDigest());
  }
  if (isRunnerRuntimeProvider(options.profile)) {
    return formatRuntimeCapabilityReport(
      digitalOceanRuntimeCapabilityDigest({
        bootstrapVersion: options.bootstrapVersion,
        runnerVersion: options.runnerVersion,
        filesystemConfinementReadiness: options.filesystemConfinementReadiness,
      }),
    );
  }
  return detectRuntimeCapabilities(options).then(formatRuntimeCapabilityReport);
}

export async function detectRuntimeCapabilities(
  options: DetectRuntimeCapabilitiesOptions = {},
): Promise<RuntimeCapabilityReport> {
  const runner = options.runner ?? defaultRuntimeCapabilityRunner;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env = options.env ?? process.env;

  const commandEntries = await Promise.all(
    COMMAND_PROBES.map(async (probe): Promise<[RuntimeCommandName, RuntimeCapabilityProbe]> => {
      const capability = await probeCommand(runner, probe.args, probe.parse, {
        timeoutMs,
        missingGuidance: "missingGuidance" in probe ? probe.missingGuidance : undefined,
      });
      return [probe.name, capability];
    }),
  );
  const commands = {} as Record<RuntimeCommandName, RuntimeCapabilityProbe>;
  for (const [name, capability] of commandEntries) {
    commands[name] = capability;
  }

  const pdfEntries = await Promise.all(
    PDF_TOOLS.map(async (tool): Promise<[PdfToolName, RuntimeCapabilityProbe]> => {
      const capability = await probeCommand(
        runner,
        [tool, "-v"],
        (text) => parseVersion(text, new RegExp(`\\b${tool}\\s+version\\s+([0-9][A-Za-z0-9._+-]*)`, "i"), tool),
        {
          timeoutMs,
          missingGuidance:
            "PDF inspection/conversion via Poppler is unavailable; do not assume PDF text or raster extraction.",
        },
      );
      return [tool, capability];
    }),
  );
  const pdf = {} as RuntimeCapabilityReport["pdf"];
  for (const [tool, capability] of pdfEntries) {
    pdf[tool] = capability;
  }
  const pythonEntries = await Promise.all(
    PYTHON_MODULE_PROBES.map(
      async (probe): Promise<[PythonModuleProbe["name"], RuntimeCapabilityProbe]> => [
        probe.name,
        await probePythonModule(runner, timeoutMs, probe),
      ],
    ),
  );
  const python = {} as RuntimeCapabilityReport["python"];
  for (const [name, capability] of pythonEntries) {
    python[name] = capability;
  }
  const [magickPdfDelegate, chromium, fonts] = await Promise.all([
    probeMagickPdfDelegate(runner, timeoutMs),
    probeChromium(runner, timeoutMs, env, options.chromiumCandidates ?? DEFAULT_CHROMIUM_CANDIDATES),
    probeFonts(runner, timeoutMs),
  ]);
  pdf.magickPdfDelegate = magickPdfDelegate;

  return {
    commands,
    python,
    pdf,
    browser: {
      chromium,
    },
    fonts,
  };
}

export function formatRuntimeCapabilityReport(report: RuntimeCapabilityReport): string {
  return [
    "Runtime capabilities (worker preflight):",
    "Commands:",
    ...COMMAND_PROBES.map((probe) => `- ${probe.name}: ${formatProbe(report.commands[probe.name])}`),
    "Python:",
    ...PYTHON_MODULE_PROBES.map(
      (probe) => `- Python ${probe.module} import: ${formatProbe(report.python[probe.name])}`,
    ),
    "PDF:",
    ...PDF_TOOLS.map((tool) => `- ${tool}: ${formatProbe(report.pdf[tool])}`),
    `- ImageMagick PDF delegate: ${formatProbe(report.pdf.magickPdfDelegate)}`,
    "Browser:",
    `- Chromium launch: ${formatProbe(report.browser.chromium)}`,
    "Fonts:",
    `- Fonts: ${formatProbe(report.fonts, report.fonts.families)}`,
    "Guidance:",
    "- Only call commands marked available. Treat missing, unsupported, timeout, degraded, or unknown capabilities as unavailable unless the user explicitly supplies an alternate path.",
    "- This report is sanitized: it intentionally omits environment variables, secrets, raw command output, and filesystem paths.",
  ].join("\n");
}

async function probeCommand(
  runner: RuntimeCapabilityRunner,
  args: readonly string[],
  parse: (text: string) => string | null,
  options: { timeoutMs: number; missingGuidance?: string },
): Promise<RuntimeCapabilityProbe> {
  const result = await runner.run(args, { timeoutMs: options.timeoutMs });
  if (result.timedOut) {
    return { status: "timeout", guidance: "Probe timed out; do not rely on this capability." };
  }
  if (result.exitCode === 127) {
    return { status: "missing", guidance: options.missingGuidance };
  }
  const version = parse(combinedOutput(result));
  if (version) return { status: "available", version };
  if (result.exitCode === 0) {
    return { status: "degraded", guidance: "Command responded, but its version output was not recognized." };
  }
  return { status: "missing", guidance: options.missingGuidance };
}

async function probePythonModule(
  runner: RuntimeCapabilityRunner,
  timeoutMs: number,
  { module, label, use }: PythonModuleProbe,
): Promise<RuntimeCapabilityProbe> {
  const result = await runner.run(["python3", "-c", `import ${module}; print(${module}.__version__)`], { timeoutMs });
  if (result.timedOut) {
    return { status: "timeout", guidance: `${label} import timed out; do not rely on ${use}.` };
  }
  if (result.exitCode !== 0) {
    return { status: "missing", guidance: `${label} is not available; do not import ${module} or rely on ${use}.` };
  }
  const version = parseVersion(combinedOutput(result), /^([0-9][A-Za-z0-9._+-]*)$/m, label);
  if (version) return { status: "available", version };
  return { status: "degraded", guidance: `${label} import responded, but its version output was not recognized.` };
}

async function probeMagickPdfDelegate(
  runner: RuntimeCapabilityRunner,
  timeoutMs: number,
): Promise<RuntimeCapabilityProbe> {
  const result = await runner.run(["magick", "-list", "format", "PDF"], { timeoutMs });
  if (result.timedOut) {
    return { status: "timeout", guidance: "ImageMagick PDF delegate probe timed out; do not use magick for PDFs." };
  }
  if (result.exitCode === 127) {
    return { status: "unsupported", guidance: "ImageMagick is not installed; do not use magick for PDF conversion." };
  }
  const output = combinedOutput(result);
  const match = output.match(/^\s*PDF\*?\s+([r-][w-]?\+?)\s+/im);
  if (!match) {
    return { status: "unsupported", guidance: "ImageMagick PDF delegate was not proven; do not use magick for PDFs." };
  }
  return {
    status: "degraded",
    guidance:
      "PDF delegate is listed, but end-to-end PDF conversion is not proven; prefer Poppler tools when available.",
  };
}

async function probeChromium(
  runner: RuntimeCapabilityRunner,
  timeoutMs: number,
  env: Record<string, string | undefined>,
  chromiumCandidates: readonly string[],
): Promise<RuntimeCapabilityProbe> {
  const candidates = uniqueStrings([env.CHROMIUM_PATH, ...chromiumCandidates].filter(isNonEmptyString));
  if (candidates.length === 0) {
    return { status: "missing", guidance: "No Chromium candidate is configured; browser launch is unavailable." };
  }

  let sawDegraded = false;
  for (const command of candidates) {
    const result = await runner.run(
      [command, "--headless=new", "--disable-gpu", "--no-sandbox", "--dump-dom", "about:blank"],
      {
        timeoutMs,
      },
    );
    if (result.timedOut) {
      return { status: "timeout", guidance: "Chromium launch timed out; avoid browser-dependent self-checks." };
    }
    if (result.exitCode === 127) continue;
    if (result.exitCode === 0 && /<html[\s>]/i.test(combinedOutput(result))) {
      return { status: "available", version: "launch ok" };
    }
    sawDegraded = true;
  }

  return sawDegraded
    ? { status: "degraded", guidance: "A Chromium candidate exists, but headless launch was not proven." }
    : { status: "missing", guidance: "Chromium is not available; browser launch is unavailable." };
}

async function probeFonts(
  runner: RuntimeCapabilityRunner,
  timeoutMs: number,
): Promise<RuntimeCapabilityReport["fonts"]> {
  const result = await runner.run(["fc-match", "-f", "%{family}\\n", "sans-serif"], { timeoutMs });
  if (result.timedOut) {
    return { status: "timeout", guidance: "Font probe timed out; do not assume system fonts beyond browser defaults." };
  }
  if (result.exitCode === 127) {
    return { status: "unknown", guidance: "fontconfig is unavailable; system font inventory was not probed." };
  }
  const family = parseFontFamily(combinedOutput(result));
  if (family) return { status: "available", families: [family] };
  if (result.exitCode === 0) {
    return { status: "degraded", guidance: "fontconfig responded, but font output was not recognized." };
  }
  return { status: "unknown", guidance: "System font inventory was not probed." };
}

function formatProbe(probe: RuntimeCapabilityProbe, families?: readonly string[]): string {
  const version = families && families.length > 0 ? families.join(", ") : probe.version;
  const versionPart = version ? ` (${version})` : "";
  const guidancePart = probe.guidance ? ` — ${probe.guidance}` : "";
  return `${probe.status}${versionPart}${guidancePart}`;
}

function parseVersion(text: string, pattern: RegExp, prefix: string): string | null {
  const match = text.match(pattern);
  const version = sanitizeVersion(match?.[1]);
  if (!version) return null;
  return `${prefix} ${version}`;
}

function sanitizeVersion(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || !/^[A-Za-z0-9._+-]+$/.test(trimmed)) return null;
  return trimmed;
}

function parseFontFamily(text: string): string | null {
  const firstLine = text
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  const family = firstLine?.split(",")[0]?.trim();
  if (!family || !/^[A-Za-z0-9 .'+-]+$/.test(family)) return null;
  return family;
}

function combinedOutput(result: RuntimeCommandResult): string {
  return `${result.stdout}\n${result.stderr}`;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()))];
}

export const defaultRuntimeCapabilityRunner: RuntimeCapabilityRunner = {
  async run(args, options = {}) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let proc: ReturnType<typeof Bun.spawn> | null = null;
    let timedOut = false;
    try {
      proc = Bun.spawn([...args], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: minimalProbeEnv(),
      });
    } catch {
      return { exitCode: 127, stdout: "", stderr: "" };
    }

    const timer = setTimeout(() => {
      timedOut = true;
      proc?.kill();
    }, timeoutMs);
    timer.unref?.();

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        readProcessOutput(proc.stdout instanceof ReadableStream ? proc.stdout : null),
        readProcessOutput(proc.stderr instanceof ReadableStream ? proc.stderr : null),
        proc.exited.catch(() => 1),
      ]);
      return { exitCode, stdout, stderr, timedOut };
    } finally {
      clearTimeout(timer);
    }
  },
};

async function readProcessOutput(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return "";
  const text = await new Response(stream).text();
  return text.length > MAX_CAPTURED_OUTPUT_BYTES ? text.slice(0, MAX_CAPTURED_OUTPUT_BYTES) : text;
}

function minimalProbeEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  copyEnv(env, "PATH");
  copyEnv(env, "HOME");
  copyEnv(env, "TMPDIR");
  copyEnv(env, "LANG");
  copyEnv(env, "LC_ALL");
  return env;
}

function copyEnv(target: Record<string, string>, key: string): void {
  const value = process.env[key];
  if (typeof value === "string" && value.length > 0) target[key] = value;
}
