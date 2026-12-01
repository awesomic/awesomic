import { describe, expect, test } from "bun:test";
import { EXPECTED_FILESYSTEM_CONFINEMENT_READINESS } from "@/runtime/filesystem-confinement-readiness.ts";
import {
  SANDBOX_FFMPEG_VERSION,
  SANDBOX_GH_VERSION,
  SANDBOX_PLAYWRIGHT_VERSION,
  SANDBOX_PYTHON_LIBRARY_SMOKE_COMMAND,
  SANDBOX_PYTHON_LIBRARY_SMOKE_PROBES,
  SANDBOX_PYTHON_PLAYWRIGHT_SMOKE_COMMAND,
  SANDBOX_RIPGREP_VERSION,
  SANDBOX_TOOLCHAIN_SMOKE_COMMAND,
  SANDBOX_TOOLCHAIN_SMOKE_PROBES,
} from "@/sandbox/image/manifest.ts";
import {
  clearRuntimeCapabilityCacheForTests,
  detectRuntimeCapabilities,
  formatRuntimeCapabilityReport,
  getRuntimeCapabilityPrompt,
  type RuntimeCapabilityRunner,
  type RuntimeCommandResult,
  runtimeCapabilityPromptDigest,
} from "../runtime-capabilities.ts";
import {
  digitalOceanRuntimeCapabilityDigest,
  GITHUB_CLI_MISSING_GUIDANCE,
  VERCEL_RUNTIME_CAPABILITY_DIGEST_MARKERS,
  vercelRuntimeCapabilityDigest,
} from "../runtime-capability-digests.ts";

const readyConfinement = {
  ...EXPECTED_FILESYSTEM_CONFINEMENT_READINESS,
  executable_sha256: "a".repeat(64),
};

function ok(stdout: string): RuntimeCommandResult {
  return { exitCode: 0, stdout, stderr: "" };
}

function missing(): RuntimeCommandResult {
  return { exitCode: 127, stdout: "", stderr: "not found" };
}

function timeout(): RuntimeCommandResult {
  return { exitCode: null, stdout: "", stderr: "", timedOut: true };
}

function fakeRunner(results: Record<string, RuntimeCommandResult>): RuntimeCapabilityRunner & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async run(args) {
      const key = args.join(" ");
      calls.push(key);
      return results[key] ?? missing();
    },
  };
}

describe("runtime capability preflight", () => {
  test("digest is stable for identical prompts and changes with runtime content", () => {
    expect(runtimeCapabilityPromptDigest("same runtime")).toBe(runtimeCapabilityPromptDigest("same runtime"));
    expect(runtimeCapabilityPromptDigest("same runtime")).not.toBe(runtimeCapabilityPromptDigest("changed runtime"));
    expect(runtimeCapabilityPromptDigest("same runtime")).toMatch(/^[a-f0-9]{64}$/);
  });

  test("pins the Vercel static digest to the sandbox manifest and blocks zip/pip assumptions", () => {
    expect(VERCEL_RUNTIME_CAPABILITY_DIGEST_MARKERS).toEqual([
      "0.160.0",
      "2.1.322",
      "1.3.2",
      "1.52.0",
      "/opt/somic-pw",
      "mcp-browser.js",
      "mcp-quality.js",
      "mcp-imagegen.js",
      "/opt/somic-remotion/template/node_modules/.remotion/chrome-headless-shell/linux64/chrome-headless-shell-linux64/headless_shell",
    ]);

    const report = vercelRuntimeCapabilityDigest();
    expect(report.commands.zip).toMatchObject({ status: "missing" });
    expect(report.commands.pip3).toMatchObject({ status: "missing" });
    expect(report.browser.chromium.status).toBe("available");

    const formatted = formatRuntimeCapabilityReport(report);
    expect(formatted).toContain("Do not install Python packages at runtime");
    expect(formatted).not.toContain("/opt/somic-pw");
  });

  // The digest is a self-report the agent trusts without probing, so every
  // "available" here must be something the snapshot build actually asserts.
  // These three were wrong or needlessly hedged: ffmpeg and ffprobe have been
  // installed to /usr/local/bin by SANDBOX_FFMPEG_INSTALL_COMMAND and smoked
  // ever since it landed, python3 is in SANDBOX_SYSTEM_PACKAGES, and rg is now
  // baked from a pinned release (#2207).
  test("reports the baked toolchain truthfully, sourced from the snapshot manifest", () => {
    const report = vercelRuntimeCapabilityDigest();

    expect(report.commands.rg.status).toBe("available");
    expect(report.commands.rg.version).toContain(`ripgrep ${SANDBOX_RIPGREP_VERSION}`);
    expect(report.commands.ffmpeg.status).toBe("available");
    expect(report.commands.ffmpeg.version).toContain(SANDBOX_FFMPEG_VERSION);
    expect(report.commands.python3.status).toBe("available");
    expect(report.commands.git.status).toBe("available");

    // Every command advertised as baked must be one the build-time smoke asserts.
    for (const name of ["rg", "ffmpeg", "python3", "git", "jq", "bc", "rsync", "psql", "ss"] as const) {
      expect(report.commands[name].status).toBe("available");
      expect(SANDBOX_TOOLCHAIN_SMOKE_PROBES).toHaveProperty(name);
      expect(SANDBOX_TOOLCHAIN_SMOKE_COMMAND).toContain(SANDBOX_TOOLCHAIN_SMOKE_PROBES[name]);
    }
    for (const tool of ["pdfinfo", "pdftotext", "pdftoppm"] as const) {
      expect(report.pdf[tool].status).toBe("available");
      expect(SANDBOX_TOOLCHAIN_SMOKE_COMMAND).toContain(SANDBOX_TOOLCHAIN_SMOKE_PROBES[tool]);
    }
    // Pillow and NumPy are smoked with the same import the worker preflight runs.
    for (const [name, module] of [
      ["pil", "PIL"],
      ["numpy", "numpy"],
    ] as const) {
      expect(report.python[name].status).toBe("available");
      expect(SANDBOX_TOOLCHAIN_SMOKE_COMMAND).toContain(SANDBOX_TOOLCHAIN_SMOKE_PROBES[name]);
      expect(SANDBOX_TOOLCHAIN_SMOKE_PROBES[name]).toContain(`import ${module};`);
    }
    // SciPy, OpenCV and fontTools come from the Python wheel install, so their
    // smoke runs after it; it imports what the worker preflight imports.
    for (const [name, module] of [
      ["scipy", "scipy"],
      ["cv2", "cv2"],
      ["fonttools", "fontTools"],
      ["openpyxl", "openpyxl"],
      ["pypdf", "pypdf"],
      ["cairosvg", "cairosvg"],
      ["yaml", "yaml"],
    ] as const) {
      expect(report.python[name].status).toBe("available");
      expect(SANDBOX_PYTHON_LIBRARY_SMOKE_COMMAND).toContain(SANDBOX_PYTHON_LIBRARY_SMOKE_PROBES[name]);
      expect(SANDBOX_PYTHON_LIBRARY_SMOKE_PROBES[name]).toContain(`import ${module};`);
    }

    const formatted = formatRuntimeCapabilityReport(report);
    expect(formatted).toContain(`- rg: available (ripgrep ${SANDBOX_RIPGREP_VERSION}`);
    expect(formatted).toContain("- jq: available");
    expect(formatted).toContain("- pdftoppm: available");
    expect(formatted).toContain("- psql: available");
    expect(formatted).toContain("- ss: available");
    expect(formatted).toContain("- Python PIL import: available");
    expect(formatted).toContain("- Python numpy import: available");
    // The archive's NumPy is 1.21; the agent must not write 2.x-only calls.
    expect(report.python.numpy.version).toContain("NumPy 1.x API");
    expect(formatted).not.toContain("do not import PIL");
    expect(formatted).not.toContain("do not import numpy");
    expect(formatted).toContain("- Python scipy import: available (SciPy 1.10");
    expect(formatted).toContain("- Python cv2 import: available (opencv-python-headless 4.11");
    expect(formatted).toContain("- Python fontTools import: available (fontTools 4.60");
    // Headless OpenCV has no window backend; say so before the agent calls imshow.
    expect(report.python.cv2.version).toContain("cv2.imshow is unavailable");
    // Unzipped wheels install no console scripts; point at the module entry points.
    expect(report.python.fonttools.version).toContain("no pyftsubset/ttx commands");
    expect(report.python.fonttools.version).toContain("python3 -m fontTools.subset");
    expect(report.python.fonttools.version).toContain("python3 -m fontTools.ttx");
    expect(formatted).toContain("- Python openpyxl import: available (openpyxl 3.1");
    expect(formatted).toContain("- Python pypdf import: available (pypdf 6.21");
    expect(formatted).toContain("- Python cairosvg import: available (CairoSVG 2.8");
    expect(formatted).toContain("- Python yaml import: available (PyYAML 6.0");
    // No optional extras and no console scripts: say what does not work and what does.
    expect(report.python.pypdf.version).toContain("AES-encrypted PDFs do not open");
    expect(report.python.cairosvg.version).toContain("python3 -m cairosvg");
    expect(formatted).not.toContain("System ffmpeg is unavailable");
    expect(formatted).not.toContain("Poppler is not baked");
    // ImageMagick 6 is baked and its smoke reads a PDF back, so the PDF line is
    // available and names the IM6 commands (there is no `magick`).
    expect(report.pdf.magickPdfDelegate.status).toBe("available");
    expect(SANDBOX_TOOLCHAIN_SMOKE_COMMAND).toContain(SANDBOX_TOOLCHAIN_SMOKE_PROBES.imagemagick);
    expect(SANDBOX_TOOLCHAIN_SMOKE_PROBES.imagemagick).toContain("convert pdf:- png:- | identify -");
    expect(formatted).toContain("- ImageMagick PDF delegate: available (ImageMagick 6");
    expect(formatted).toContain("identify, convert, mogrify (no magick)");
    expect(formatted).not.toContain("ImageMagick is not baked");
    // Python scripts import the baked Playwright (prod 2026-10-28: "No module
    // named 'playwright'"), and a Playwright the agent installs itself at the
    // baked version needs no download either (prod 2026-10-30).
    expect(formatted).toContain(
      `chromium-headless-shell, for any Node/Bun or Python \`playwright\` ${SANDBOX_PLAYWRIGHT_VERSION} (yours too) with no download`,
    );
    expect(SANDBOX_PYTHON_PLAYWRIGHT_SMOKE_COMMAND).toContain('PLAYWRIGHT_BROWSERS_PATH="$registry" python3 -c');
    // Any other version must install its browser, and only the one it needs.
    expect(formatted).toContain(
      "another Playwright version: run `bunx playwright install chromium-headless-shell` in that project first",
    );
  });

  // Production, 7 days to 2026-11-04: "gh: command not found" in 9 chats, even
  // though the report said gh was missing. The Vercel snapshot now bakes the
  // pinned gh, so its report says available -- tied to the build smoke -- and
  // names $GH_TOKEN only as conditional on GitHub being connected. The droplet
  // and a worker without gh still say missing and point at curl.
  test("reports the baked gh on Vercel and gh as missing where it is not installed", async () => {
    const vercel = vercelRuntimeCapabilityDigest().commands.gh;
    expect(SANDBOX_TOOLCHAIN_SMOKE_PROBES.gh).toBe("gh --version");
    expect(SANDBOX_TOOLCHAIN_SMOKE_COMMAND).toContain(SANDBOX_TOOLCHAIN_SMOKE_PROBES.gh);
    expect(vercel.status).toBe("available");
    expect(vercel.version).toContain(`GitHub CLI ${SANDBOX_GH_VERSION}`);
    // gh refuses even a public read without a token (measured in a Vercel sandbox,
    // 2026-11-04: "gh auth login", exit 4), so the line names curl for chats
    // without GitHub connected.
    expect(vercel.version).toContain("needs $GH_TOKEN, which a chat has only when GitHub is connected");
    expect(vercel.version).toContain("without it use curl");
    expect(formatRuntimeCapabilityReport(vercelRuntimeCapabilityDigest())).toContain(
      `- gh: available (GitHub CLI ${SANDBOX_GH_VERSION}, on PATH;`,
    );

    const droplet = digitalOceanRuntimeCapabilityDigest({ bootstrapVersion: "runner-cloud-init-v17" }).commands.gh;
    const worker = (await detectRuntimeCapabilities({ runner: fakeRunner({}), env: {}, chromiumCandidates: [] }))
      .commands.gh;
    for (const probe of [droplet, worker]) {
      expect(probe).toEqual({ status: "missing", guidance: GITHUB_CLI_MISSING_GUIDANCE });
    }
    // The missing line is identical for every chat, so it must not name $GH_TOKEN:
    // a chat without GitHub connected has no token.
    expect(GITHUB_CLI_MISSING_GUIDANCE).toContain("curl");
    expect(GITHUB_CLI_MISSING_GUIDANCE).not.toContain("GH_TOKEN");
  });

  test("does not promise jq, bc, rsync, psql, ss or Python libraries on a droplet whose bootstrap never installs them", () => {
    const report = digitalOceanRuntimeCapabilityDigest({ bootstrapVersion: "runner-cloud-init-v17" });
    for (const name of ["jq", "bc", "rsync", "psql", "ss"] as const) {
      expect(report.commands[name].status).toBe("unknown");
    }
    for (const name of ["numpy", "scipy", "cv2", "fonttools", "openpyxl", "pypdf", "cairosvg", "yaml"] as const) {
      expect(report.python[name].status).toBe("unknown");
    }
  });


  test("gates droplet git on the bootstrap that installs it", () => {
    // Bootstrap v3 is the release that adds git for cloning dynamic-app repos.
    // A pre-v3 immutable droplet never got it, and advertising it there would
    // send the agent into "fatal: not a git repository" with no way forward.
    expect(
      digitalOceanRuntimeCapabilityDigest({ bootstrapVersion: "runner-cloud-init-v3" }).commands.git,
    ).toMatchObject({ status: "available" });
    expect(
      digitalOceanRuntimeCapabilityDigest({ bootstrapVersion: "runner-cloud-init-v17" }).commands.git,
    ).toMatchObject({ status: "available" });

    const preV3 = digitalOceanRuntimeCapabilityDigest({ bootstrapVersion: "runner-cloud-init-v2" }).commands.git;
    expect(preV3.status).toBe("missing");
    expect(preV3.guidance).toContain("v3");
  });

  test("describes droplet bootstrap v6+ as Node-capable", () => {
    expect(
      digitalOceanRuntimeCapabilityDigest({ bootstrapVersion: "runner-cloud-init-v6" }).commands.node,
    ).toMatchObject({
      status: "available",
      version: "node 24 runtime",
    });
    expect(
      digitalOceanRuntimeCapabilityDigest({ bootstrapVersion: "runner-cloud-init-v7" }).commands.node,
    ).toMatchObject({
      status: "available",
      version: "node 24 runtime",
    });
  });

  test("caches prompts by runtime profile without cross-profile bleed", async () => {
    clearRuntimeCapabilityCacheForTests();
    const workerRunner = fakeRunner({
      "rg --version": ok("ripgrep 14.1.1\n"),
      "bun --version": ok("1.2.20\n"),
      "python3 --version": ok("Python 3.12.5\n"),
      "curl --version": ok("curl 8.7.1\n"),
      "zip -v": ok("This is Zip 3.0\n"),
    });

    const workerPrompt = await getRuntimeCapabilityPrompt({
      profile: "worker",
      runner: workerRunner,
      env: {},
      chromiumCandidates: [],
    });
    const workerPromptAgain = await getRuntimeCapabilityPrompt({
      profile: "worker",
      runner: fakeRunner({ "rg --version": ok("ripgrep 99.0.0\n") }),
      env: {},
      chromiumCandidates: [],
    });
    const vercelPrompt = await getRuntimeCapabilityPrompt({ profile: "vercel" });
    const dropletV16Prompt = await getRuntimeCapabilityPrompt({
      profile: "digitalocean",
      bootstrapVersion: "runner-cloud-init-v16",
      runnerVersion: "runner-daemon-v9",
      filesystemConfinementReadiness: readyConfinement,
    });

    expect(workerPromptAgain).toBe(workerPrompt);
    expect(workerRunner.calls.filter((call) => call === "rg --version")).toHaveLength(1);
    expect(workerPrompt).toContain("- rg: available (ripgrep 14.1.1)");
    expect(vercelPrompt).toContain("Vercel sandbox snapshot");
    // Distinguishes the static Vercel digest from the probed worker report:
    // the worker's fake runner reports ripgrep 14.1.1, the snapshot bakes 15.2.0.
    expect(vercelPrompt).toContain(`- rg: available (ripgrep ${SANDBOX_RIPGREP_VERSION}`);
    expect(dropletV16Prompt).not.toContain("app_runtime_provision");
    // A provisioning-capable droplet needs the private runner (the edition's stub reports none).
  });


  test("builds a deterministic available matrix from sanitized command probes", async () => {
    const runner = fakeRunner({
      "rg --version": ok("ripgrep 14.1.1\nfeatures:+pcre2\n"),
      "node --version": ok("v22.11.0\n"),
      "bun --version": ok("1.2.20\n"),
      "python3 --version": ok("Python 3.12.5\n"),
      "pip3 --version": ok("pip 24.2 from /venv/lib/python3.12/site-packages/pip (python 3.12)\n"),
      "curl --version": ok("curl 8.7.1 (x86_64-apple-darwin) libcurl/8.7.1\n"),
      "zip -v": ok("This is Zip 3.0 (July 5th 2008), by Info-ZIP.\n"),
      "ffmpeg -version": ok("ffmpeg version 7.1 Copyright\n"),
      "git --version": ok("git version 2.47.1\n"),
      // Verbatim first lines from amazonlinux:2023 (2026-10-16).
      "jq --version": ok("jq-1.8.1\n"),
      "bc --version": ok(
        "bc 1.07.1\nCopyright 1991-1994, 1997, 1998, 2000, 2004, 2006, 2008, 2012-2017 Free Software\n",
      ),
      "rsync --version": ok("rsync  version 3.5.1  protocol version 33\n"),
      // Verbatim from a Vercel sandbox with postgresql18 and iproute (2026-10-22).
      "psql --version": ok("psql (PostgreSQL) 18.4\n"),
      "ss --version": ok("ss utility, iproute2-6.10.0\n"),
      "gh --version": ok("gh version 2.62.0 (2024-11-14)\nhttps://github.com/cli/cli/releases/tag/v2.62.0\n"),
      "python3 -c import PIL; print(PIL.__version__)": ok("10.4.0\n"),
      // Verbatim from amazonlinux:2023 with python3-numpy (2026-10-24).
      "python3 -c import numpy; print(numpy.__version__)": ok("1.21.1\n"),
      // Verbatim from a Vercel sandbox with the pinned wheels (2026-11-03).
      "python3 -c import scipy; print(scipy.__version__)": ok("1.10.1\n"),
      "python3 -c import cv2; print(cv2.__version__)": ok("4.11.0\n"),
      "python3 -c import fontTools; print(fontTools.__version__)": ok("4.60.2\n"),
      "python3 -c import openpyxl; print(openpyxl.__version__)": ok("3.1.5\n"),
      "python3 -c import pypdf; print(pypdf.__version__)": ok("6.21.4\n"),
      "python3 -c import cairosvg; print(cairosvg.__version__)": ok("2.8.2\n"),
      "python3 -c import yaml; print(yaml.__version__)": ok("6.0.3\n"),
      "pdfinfo -v": ok("pdfinfo version 24.02.0\n"),
      "pdftotext -v": ok("pdftotext version 24.02.0\n"),
      "pdftoppm -v": ok("pdftoppm version 24.02.0\n"),
      "magick -list format PDF": ok(" PDF* rw+   Portable Document Format\n"),
      "chromium --headless=new --disable-gpu --no-sandbox --dump-dom about:blank": ok("<html><body></body></html>\n"),
      "fc-match -f %{family}\\n sans-serif": ok("Inter\n"),
    });

    const report = await detectRuntimeCapabilities({
      runner,
      env: {},
      chromiumCandidates: ["chromium"],
    });

    expect(Object.keys(report.commands)).toEqual([
      "rg",
      "node",
      "bun",
      "python3",
      "pip3",
      "curl",
      "zip",
      "ffmpeg",
      "git",
      "jq",
      "bc",
      "rsync",
      "psql",
      "ss",
      "gh",
    ]);
    expect(report.commands.git).toMatchObject({ status: "available", version: "git 2.47.1" });
    expect(report.commands.jq).toMatchObject({ status: "available", version: "jq 1.8.1" });
    expect(report.commands.bc).toMatchObject({ status: "available", version: "bc 1.07.1" });
    expect(report.commands.rsync).toMatchObject({ status: "available", version: "rsync 3.5.1" });
    expect(report.commands.psql).toMatchObject({ status: "available", version: "psql 18.4" });
    expect(report.commands.ss).toMatchObject({ status: "available", version: "iproute2 6.10.0" });
    expect(report.commands.gh).toMatchObject({ status: "available", version: "gh 2.62.0" });
    expect(report.commands.rg).toMatchObject({ status: "available", version: "ripgrep 14.1.1" });
    expect(report.commands.node).toMatchObject({ status: "available", version: "node v22.11.0" });
    expect(report.python.pil).toMatchObject({ status: "available", version: "Pillow 10.4.0" });
    expect(report.python.numpy).toMatchObject({ status: "available", version: "NumPy 1.21.1" });
    expect(report.python.scipy).toMatchObject({ status: "available", version: "SciPy 1.10.1" });
    expect(report.python.cv2).toMatchObject({ status: "available", version: "OpenCV 4.11.0" });
    expect(report.python.fonttools).toMatchObject({ status: "available", version: "fontTools 4.60.2" });
    expect(report.python.openpyxl).toMatchObject({ status: "available", version: "openpyxl 3.1.5" });
    expect(report.python.pypdf).toMatchObject({ status: "available", version: "pypdf 6.21.4" });
    expect(report.python.cairosvg).toMatchObject({ status: "available", version: "CairoSVG 2.8.2" });
    expect(report.python.yaml).toMatchObject({ status: "available", version: "PyYAML 6.0.3" });
    expect(report.pdf.pdfinfo).toMatchObject({ status: "available", version: "pdfinfo 24.02.0" });
    expect(report.pdf.magickPdfDelegate.status).toBe("degraded");
    expect(report.browser.chromium).toMatchObject({ status: "available" });
    expect(report.fonts).toMatchObject({ status: "available", families: ["Inter"] });

    const formatted = formatRuntimeCapabilityReport(report);
    expect(formatted).toContain("Runtime capabilities (worker preflight):");
    expect(formatted).toContain("- node: available (node v22.11.0)");
    expect(formatted).toContain("- ImageMagick PDF delegate: degraded");
    expect(formatted).toContain("- Fonts: available (Inter)");
    expect(formatted).toContain("- Python numpy import: available (NumPy 1.21.1)");
  });

  // Older iproute2 releases (Ubuntu 20.04, a possible droplet image) print a
  // date-stamped tag instead of a semver; both forms must read as available.
  test("reads ss's version from both iproute2 version formats", async () => {
    for (const [output, version] of [
      ["ss utility, iproute2-6.10.0\n", "iproute2 6.10.0"],
      ["ss utility, iproute2-ss200127\n", "iproute2 200127"],
    ] as const) {
      const report = await detectRuntimeCapabilities({
        runner: fakeRunner({ "ss --version": ok(output) }),
        env: {},
        chromiumCandidates: [],
      });
      expect(report.commands.ss).toEqual({ status: "available", version });
    }
  });

  test("reports missing node/pip as unavailable with guidance to use Bun paths", async () => {
    const runner = fakeRunner({
      "rg --version": ok("ripgrep 14.1.1\n"),
      "bun --version": ok("1.2.20\n"),
      "python3 --version": ok("Python 3.12.5\n"),
      "curl --version": ok("curl 8.7.1\n"),
      "zip -v": ok("This is Zip 3.0\n"),
    });

    const report = await detectRuntimeCapabilities({
      runner,
      env: {},
      chromiumCandidates: ["chromium"],
    });

    expect(report.commands.node).toMatchObject({
      status: "missing",
      guidance: "Do not call node or npm; use Bun-native commands instead.",
    });
    expect(report.commands.pip3).toMatchObject({
      status: "missing",
      guidance:
        "Do not install Python packages at runtime; ask for preinstalled capabilities or use Bun when possible.",
    });
    expect(report.python.numpy).toMatchObject({
      status: "missing",
      guidance: "NumPy is not available; do not import numpy or rely on Python numeric arrays.",
    });
    expect(report.python.cv2).toMatchObject({
      status: "missing",
      guidance: "OpenCV is not available; do not import cv2 or rely on Python computer vision.",
    });
    expect(report.python.cairosvg).toMatchObject({
      status: "missing",
      guidance: "CairoSVG is not available; do not import cairosvg or rely on Python SVG rendering.",
    });
    expect(report.pdf.magickPdfDelegate.status).toBe("unsupported");
    expect(formatRuntimeCapabilityReport(report)).toContain("Do not call node or npm");
  });

  test("marks timed out probes without retry loops", async () => {
    const runner = fakeRunner({
      "rg --version": ok("ripgrep 14.1.1\n"),
      "bun --version": ok("1.2.20\n"),
      "ffmpeg -version": timeout(),
      "chromium --headless=new --disable-gpu --no-sandbox --dump-dom about:blank": timeout(),
    });

    const report = await detectRuntimeCapabilities({
      runner,
      env: {},
      chromiumCandidates: ["chromium"],
    });

    expect(report.commands.ffmpeg.status).toBe("timeout");
    expect(report.browser.chromium.status).toBe("timeout");
    expect(runner.calls.filter((call) => call.startsWith("ffmpeg "))).toHaveLength(1);
    expect(runner.calls.filter((call) => call.startsWith("chromium "))).toHaveLength(1);
  });

  test("malformed outputs become degraded and raw command output never leaks secrets", async () => {
    const runner = fakeRunner({
      "rg --version": ok("OPENAI_API_KEY=sk-secret-rg\n"),
      "node --version": ok("SECRET_TOKEN=sk-secret-node\n"),
      "bun --version": ok("1.2.20\n"),
      "python3 --version": ok("AWS_SECRET_ACCESS_KEY=sk-secret-python\n"),
      "python3 -c import PIL; print(PIL.__version__)": ok("PIL_SECRET=sk-secret-pil\n"),
      "python3 -c import numpy; print(numpy.__version__)": ok("NUMPY_SECRET=sk-secret-numpy\n"),
      "magick -list format PDF": ok("MAGICK_SECRET=sk-secret-magick\n"),
      "fc-match -f %{family}\\n sans-serif": ok("FONT_SECRET=sk-secret-font\n"),
    });

    const report = await detectRuntimeCapabilities({
      runner,
      env: { CHROMIUM_PATH: "/tmp/chromium-secret-name" },
      chromiumCandidates: [],
    });
    const serialized = JSON.stringify(report);
    const formatted = formatRuntimeCapabilityReport(report);

    expect(report.commands.rg.status).toBe("degraded");
    expect(report.commands.node.status).toBe("degraded");
    expect(report.python.pil.status).toBe("degraded");
    expect(report.python.numpy.status).toBe("degraded");
    expect(report.pdf.magickPdfDelegate.status).toBe("unsupported");
    expect(report.fonts.status).toBe("degraded");
    expect(serialized).not.toContain("sk-secret");
    expect(formatted).not.toContain("sk-secret");
    expect(formatted).not.toContain("/tmp/chromium-secret-name");
  });
});
