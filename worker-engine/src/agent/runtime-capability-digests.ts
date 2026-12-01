import { parseFilesystemConfinementReadiness } from "@/runtime/filesystem-confinement-readiness.ts";
import { runnerSupportsBrokeredProvisioning } from "@/runtime/runner-bootstrap.ts";
import {
  SANDBOX_BUN_VERSION,
  SANDBOX_CLAUDE_VERSION,
  SANDBOX_CODEX_VERSION,
  SANDBOX_FFMPEG_VERSION,
  SANDBOX_GH_VERSION,
  SANDBOX_MCP_BUNDLES,
  SANDBOX_OPENCODE_VERSION,
  SANDBOX_PLAYWRIGHT_VERSION,
  SANDBOX_PW_BROWSERS_PATH,
  type SANDBOX_PYTHON_LIBRARY_SMOKE_PROBES,
  SANDBOX_REMOTION_CHROME_EXECUTABLE,
  SANDBOX_RIPGREP_VERSION,
  type SANDBOX_TOOLCHAIN_SMOKE_PROBES,
} from "@/sandbox/image/manifest.ts";
import type { RuntimeCapabilityReport } from "./runtime-capabilities.ts";

/**
 * What the Vercel snapshot bakes, described for the agent.
 *
 * Every key must name a command in SANDBOX_TOOLCHAIN_SMOKE_PROBES or a module in
 * SANDBOX_PYTHON_LIBRARY_SMOKE_PROBES -- the manifest lists the snapshot builder
 * asserts at build time -- so this digest
 * cannot advertise something the build never proved. Drop a binary from the
 * manifest and this object stops compiling, instead of the worker quietly
 * promising an agent a tool that is not there.
 *
 * The two also cannot ship out of step: manifest.ts is a baked source in the
 * deploy paths filter AND in scripts/sandbox-snapshot-drift.sh, and
 * deploy-prod.yml withholds the worker `up -d` while REBUILD_SNAPSHOT is true,
 * so a manifest change reaches a live worker only after the matching rebuild
 * and repin have succeeded.
 */
const BAKED_SANDBOX_COMMANDS = {
  rg: `ripgrep ${SANDBOX_RIPGREP_VERSION} (static build, on PATH)`,
  python3: "python3 from the Amazon Linux 2023 base (`python` resolves to it too)",
  ffmpeg: `FFmpeg ${SANDBOX_FFMPEG_VERSION} static build, on PATH (ffprobe alongside it)`,
  git: "git from the Amazon Linux 2023 archives, on PATH",
  // gh reads $GH_TOKEN on its own, and refuses every GitHub request without a
  // token, even a public read ("gh auth login", exit 4). The token rides the turn only when
  // GitHub is connected, so name curl for the other chats.
  gh: `GitHub CLI ${SANDBOX_GH_VERSION}, on PATH; it needs $GH_TOKEN, which a chat has only when GitHub is connected; without it use curl`,
  jq: "jq from the Amazon Linux 2023 archives, on PATH",
  bc: "bc from the Amazon Linux 2023 archives, on PATH",
  rsync: "rsync from the Amazon Linux 2023 archives, on PATH",
  pdfinfo: "poppler-utils from the Amazon Linux 2023 archives, on PATH",
  pdftotext: "poppler-utils from the Amazon Linux 2023 archives, on PATH",
  pdftoppm: "poppler-utils from the Amazon Linux 2023 archives, on PATH",
  pil: "python3-pillow from the Amazon Linux 2023 archives, for the base python3",
  // The archive pins NumPy 1.21, so name the 1.x API: models default to 2.x idioms.
  numpy: "python3-numpy 1.21 (NumPy 1.x API) from the Amazon Linux 2023 archives, for the base python3",
  scipy: "SciPy 1.10 (pinned wheel, works with the baked NumPy 1.21), for the base python3",
  cv2: "opencv-python-headless 4.11 (no GUI: cv2.imshow is unavailable, write images to files), for the base python3",
  // Wheels are unzipped, not pip-installed, so no console scripts exist.
  fonttools:
    "fontTools 4.60 (pinned wheel, no WOFF2/brotli extra; no pyftsubset/ttx commands: use python3 -m fontTools.subset / python3 -m fontTools.ttx), for the base python3",
  openpyxl: "openpyxl 3.1 (pinned wheel: read and write .xlsx), for the base python3",
  // pypdf's AES support is the optional cryptography extra, which is not baked.
  pypdf: "pypdf 6.21 (pinned wheel, no cryptography extra: AES-encrypted PDFs do not open), for the base python3",
  // Same reason as fontTools: no console script, but the package runs as a module.
  cairosvg:
    "CairoSVG 2.8 (pinned wheel over the image's cairo library; no cairosvg command: use python3 -m cairosvg or cairosvg.svg2png), for the base python3",
  yaml: "PyYAML 6.0 (pinned wheel with the libyaml C loader; import yaml), for the base python3",
  psql: "PostgreSQL 18 client (psql, pg_dump; no server) from the Amazon Linux 2023 archives, on PATH",
  ss: "iproute from the Amazon Linux 2023 archives, on PATH",
  imagemagick:
    "ImageMagick 6 from the Amazon Linux 2023 archives: identify, convert, mogrify (no magick); convert reads PDFs",
} satisfies Partial<
  Record<keyof typeof SANDBOX_TOOLCHAIN_SMOKE_PROBES | keyof typeof SANDBOX_PYTHON_LIBRARY_SMOKE_PROBES, string>
>;

/** The GitHub CLI where a runtime does not install it (the DigitalOcean droplet
 *  bootstrap; the Vercel snapshot bakes it). This line is the same for every chat,
 *  so it does not name `$GH_TOKEN`: whether the chat has a token, and how to use
 *  it, is `githubAccessWithoutMcp`'s credential-aware instruction. */
export const GITHUB_CLI_MISSING_GUIDANCE = "Not installed; use curl instead.";

export interface StaticRuntimeCapabilityDigestOptions {
  bootstrapVersion?: string | null;
  runnerVersion?: string | null;
  filesystemConfinementReadiness?: unknown;
}

export function vercelRuntimeCapabilityDigest(): RuntimeCapabilityReport {
  return {
    commands: {
      rg: { status: "available", version: BAKED_SANDBOX_COMMANDS.rg },
      node: { status: "available", version: "node 24 runtime" },
      bun: { status: "available", version: `Bun ${SANDBOX_BUN_VERSION}` },
      python3: { status: "available", version: BAKED_SANDBOX_COMMANDS.python3 },
      pip3: {
        status: "missing",
        guidance:
          "Do not install Python packages at runtime; ask for preinstalled capabilities or use Bun when possible.",
      },
      curl: { status: "available", version: "curl-minimal from node24 base image" },
      zip: {
        status: "missing",
        guidance:
          "The zip command is not baked into the Vercel sandbox snapshot; use tar or probe before creating zip archives.",
      },
      ffmpeg: { status: "available", version: BAKED_SANDBOX_COMMANDS.ffmpeg },
      git: { status: "available", version: BAKED_SANDBOX_COMMANDS.git },
      jq: { status: "available", version: BAKED_SANDBOX_COMMANDS.jq },
      bc: { status: "available", version: BAKED_SANDBOX_COMMANDS.bc },
      rsync: { status: "available", version: BAKED_SANDBOX_COMMANDS.rsync },
      psql: { status: "available", version: BAKED_SANDBOX_COMMANDS.psql },
      ss: { status: "available", version: BAKED_SANDBOX_COMMANDS.ss },
      gh: { status: "available", version: BAKED_SANDBOX_COMMANDS.gh },
    },
    python: {
      pil: { status: "available", version: BAKED_SANDBOX_COMMANDS.pil },
      numpy: { status: "available", version: BAKED_SANDBOX_COMMANDS.numpy },
      scipy: { status: "available", version: BAKED_SANDBOX_COMMANDS.scipy },
      cv2: { status: "available", version: BAKED_SANDBOX_COMMANDS.cv2 },
      fonttools: { status: "available", version: BAKED_SANDBOX_COMMANDS.fonttools },
      openpyxl: { status: "available", version: BAKED_SANDBOX_COMMANDS.openpyxl },
      pypdf: { status: "available", version: BAKED_SANDBOX_COMMANDS.pypdf },
      cairosvg: { status: "available", version: BAKED_SANDBOX_COMMANDS.cairosvg },
      yaml: { status: "available", version: BAKED_SANDBOX_COMMANDS.yaml },
    },
    pdf: {
      pdfinfo: { status: "available", version: BAKED_SANDBOX_COMMANDS.pdfinfo },
      pdftotext: { status: "available", version: BAKED_SANDBOX_COMMANDS.pdftotext },
      pdftoppm: { status: "available", version: BAKED_SANDBOX_COMMANDS.pdftoppm },
      magickPdfDelegate: { status: "available", version: BAKED_SANDBOX_COMMANDS.imagemagick },
    },
    browser: {
      chromium: {
        status: "available",
        // Every Playwright of the baked version reaches it with no download:
        // the fallback, the Python one, or one the agent installs itself. Any
        // other version installs its own revision into the chat's browser
        // folder: name the one install so the agent does not fetch all three.
        version: `Playwright ${SANDBOX_PLAYWRIGHT_VERSION} chromium-headless-shell, for any Node/Bun or Python \`playwright\` ${SANDBOX_PLAYWRIGHT_VERSION} (yours too) with no download; another Playwright version: run \`bunx playwright install chromium-headless-shell\` in that project first`,
      },
    },
    fonts: {
      status: "available",
      families: ["system fonts", "google-noto-emoji-color-fonts"],
    },
  };
}

export function digitalOceanRuntimeCapabilityDigest(
  options: StaticRuntimeCapabilityDigestOptions = {},
): RuntimeCapabilityReport {
  let confinementReady = false;
  try {
    parseFilesystemConfinementReadiness(options.filesystemConfinementReadiness);
    confinementReady = true;
  } catch {
    confinementReady = false;
  }
  const hasProvisioning =
    runnerSupportsBrokeredProvisioning(options.bootstrapVersion, options.runnerVersion) && confinementReady;
  const hasNode = bootstrapVersionAtLeast(options.bootstrapVersion, 6);
  // Bootstrap v3 is the release that installs git so a droplet agent can clone
  // dynamic-app repos (runner-bootstrap.ts). Older immutable droplets never got
  // it and must be re-provisioned.
  const hasGit = bootstrapVersionAtLeast(options.bootstrapVersion, 3);
  const installGuidance = hasProvisioning
    ? "Available through the typed app_runtime_provision tool from official Ubuntu archives when the task needs it."
    : "Not installed by default on this droplet bootstrap; do not rely on it unless a later explicit probe proves availability.";
  return {
    commands: {
      rg: { status: "unknown", guidance: "Not installed by default on the droplet bootstrap; probe before use." },
      node: hasNode
        ? { status: "available", version: "node 24 runtime" }
        : {
            status: "missing",
            guidance: `Node is absent before droplet bootstrap v6. ${installGuidance}`,
          },
      bun: { status: "available", version: "Bun runtime from droplet bootstrap" },
      python3: { status: "unknown", guidance: installGuidance },
      pip3: { status: "unknown", guidance: installGuidance },
      curl: { status: "available", version: "curl from droplet bootstrap" },
      zip: { status: "missing", guidance: `zip is absent by default. ${installGuidance}` },
      ffmpeg: {
        status: "missing",
        guidance: `ffmpeg is absent by default. ${installGuidance} Do not rely on ffmpeg until installed or probed.`,
      },
      git: hasGit
        ? { status: "available", version: "git from droplet bootstrap" }
        : {
            status: "missing",
            guidance: `git is absent before droplet bootstrap v3. ${installGuidance}`,
          },
      // Not in the cloud-init package list; the report's closing guidance already
      // tells the agent to treat unknown as unavailable, so no per-line text here
      // (every subagent carries this digest — round-trip.test.ts caps its size).
      jq: { status: "unknown" },
      bc: { status: "unknown" },
      rsync: { status: "unknown" },
      psql: { status: "unknown" },
      ss: { status: "unknown" },
      gh: { status: "missing", guidance: GITHUB_CLI_MISSING_GUIDANCE },
    },
    python: {
      // Same short form as Poppler: the report's closing guidance already says a
      // missing capability is unavailable, and every subagent carries this digest.
      pil: { status: "missing", guidance: `Pillow is absent by default. ${installGuidance}` },
      // Not in the cloud-init package list; unknown already reads as unavailable.
      numpy: { status: "unknown" },
      scipy: { status: "unknown" },
      cv2: { status: "unknown" },
      fonttools: { status: "unknown" },
      openpyxl: { status: "unknown" },
      pypdf: { status: "unknown" },
      cairosvg: { status: "unknown" },
      yaml: { status: "unknown" },
    },
    pdf: {
      pdfinfo: { status: "missing", guidance: `Poppler is absent by default. ${installGuidance}` },
      pdftotext: { status: "missing", guidance: `Poppler is absent by default. ${installGuidance}` },
      pdftoppm: { status: "missing", guidance: `Poppler is absent by default. ${installGuidance}` },
      magickPdfDelegate: { status: "unsupported", guidance: `ImageMagick is absent by default. ${installGuidance}` },
    },
    browser: {
      chromium: { status: "missing", guidance: `Chromium is absent by default. ${installGuidance}` },
    },
    fonts: {
      status: "unknown",
      guidance: "Droplet font inventory depends on installed packages; probe before depending on specific fonts.",
    },
  };
}

function bootstrapVersionAtLeast(version: string | null | undefined, minimum: number): boolean {
  if (!version) return false;
  const match = /-v(\d+)$/.exec(version);
  return match ? Number(match[1]) >= minimum : false;
}

export const VERCEL_RUNTIME_CAPABILITY_DIGEST_MARKERS = [
  SANDBOX_CODEX_VERSION,
  SANDBOX_CLAUDE_VERSION,
  SANDBOX_OPENCODE_VERSION,
  SANDBOX_PLAYWRIGHT_VERSION,
  SANDBOX_PW_BROWSERS_PATH,
  SANDBOX_MCP_BUNDLES.browser,
  SANDBOX_MCP_BUNDLES.quality,
  SANDBOX_MCP_BUNDLES.imagegen,
  SANDBOX_REMOTION_CHROME_EXECUTABLE,
] as const;
