import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { instanceDefaults } from "@/shared/instance-defaults.ts";
import {
  buildDoctorReport,
  buildRenderEnv,
  buildRenderEnvWithBrowser,
  buildRenderPlan,
  buildStillPlan,
  CHROME_LAUNCH_REMEDIATION_HINT,
  CHROME_RESOLUTION_REMOTION_MANAGED,
  checkWorkspaceAppGate,
  DROPLET_CHROME_APT_PACKAGES,
  DROPLET_CHROME_PROVISION_OPERATION,
  DROPLET_CHROME_SELF_HEAL_INSTRUCTION,
  decorateRenderError,
  detectRuntimeProfile,
  ensureDependencies,
  initRemotionProject,
  MAX_OUTPUT_BYTES,
  PREBAKED_REMOTION_CHROME_EXECUTABLE,
  PREBAKED_REMOTION_TEMPLATE_DIR,
  PREBAKED_REMOTION_TEMPLATE_NODE_MODULES,
  parseArgs,
  REMOTION_RENDER_COMMAND,
  REMOTION_VIDEO_APP_SLUG,
  REMOTION_VIDEO_APP_URL,
  REMOTION_VIDEO_WORKSPACE_APPS_FILE,
  RENDER_VIDEO_USAGE,
  RUNTIME_GUARDS,
  resolveOutputPath,
  scanForRemoteAssetUrls,
  VERCEL_TOOLCHAIN_MISSING_MESSAGE,
  validateCompositionId,
} from "../skills/remotion-video/render-video.ts";

const roots: string[] = [];
const WORKER_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const SKILL_COPY_PATHS = [
  "src/agent/capabilities/skills/remotion-video/SKILL.md",
  ".claude/skills/remotion-video/SKILL.md",
  ".codex/skills/remotion-video/SKILL.md",
  ".opencode/skills/remotion-video/SKILL.md",
] as const;
const SCRIPT_COPY_PATHS = SKILL_COPY_PATHS.map((path) => path.replace("SKILL.md", "render-video.ts"));

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot() {
  const root = await mkdtemp(join(tmpdir(), "remotion-video-"));
  roots.push(root);
  return root;
}

async function writeGate(root: string, apps: unknown) {
  await mkdir(dirname(join(root, REMOTION_VIDEO_WORKSPACE_APPS_FILE)), { recursive: true });
  await Bun.write(join(root, REMOTION_VIDEO_WORKSPACE_APPS_FILE), JSON.stringify({ generated_at: "test", apps }));
}

describe("remotion video wrapper", () => {
  test("refuses when the workspace-local app gate is missing, malformed, or disabled", async () => {
    const root = await tempRoot();

    expect(await checkWorkspaceAppGate(root)).toMatchObject({
      ok: false,
      message: expect.stringContaining(REMOTION_VIDEO_APP_URL),
    });

    await mkdir(dirname(join(root, REMOTION_VIDEO_WORKSPACE_APPS_FILE)), { recursive: true });
    await writeFile(join(root, REMOTION_VIDEO_WORKSPACE_APPS_FILE), "not json");
    expect(await checkWorkspaceAppGate(root)).toMatchObject({ ok: false });

    await writeGate(root, []);
    expect(await checkWorkspaceAppGate(root)).toMatchObject({ ok: false });

    await writeGate(root, [REMOTION_VIDEO_APP_SLUG]);
    expect(await checkWorkspaceAppGate(root)).toEqual({ ok: true, apps: [REMOTION_VIDEO_APP_SLUG] });
  });

  test("validates composition and output paths at the boundary", async () => {
    const root = await tempRoot();

    expect(validateCompositionId("Demo_01")).toBe("Demo_01");
    expect(() => validateCompositionId("../Demo")).toThrow("Composition id");
    expect(() => resolveOutputPath(root, "/tmp/out.mp4")).toThrow("relative");
    expect(() => resolveOutputPath(root, "../out.mp4")).toThrow("inside");
    expect(() => resolveOutputPath(root, "videos/out.mov")).toThrow(".mp4");
  });

  test("builds the documented Bun Remotion CLI command with runtime guards", async () => {
    const root = await tempRoot();
    const plan = await buildRenderPlan(
      parseArgs(["render", "--composition", "Demo", "--out", "videos/demo.mp4", "--profile", "vercel"], root),
    );

    expect(plan.args.slice(0, 5)).toEqual([
      REMOTION_RENDER_COMMAND,
      "render",
      "src/Root.tsx",
      "Demo",
      join(root, "videos/demo.mp4"),
    ]);
    expect(plan.args).toContain("--concurrency");
    expect(plan.args).toContain(RUNTIME_GUARDS.vercel.concurrency);
    expect(plan.args).toContain("--gl");
    expect(plan.args).toContain("swangle");
    expect(plan.guard.maxFrames).toBe(1800);
    expect(MAX_OUTPUT_BYTES).toBe(45 * 1024 * 1024);
  });

  test("builds still-frame commands with the same runtime guards and constrained output paths", async () => {
    const root = await tempRoot();
    const plan = await buildStillPlan(
      parseArgs(
        ["still", "--composition", "Demo", "--frame", "42", "--out", "images/demo-frame.png", "--profile", "vercel"],
        root,
      ),
    );

    expect(plan.args.slice(0, 5)).toEqual([
      REMOTION_RENDER_COMMAND,
      "still",
      "src/Root.tsx",
      "Demo",
      join(root, "images/demo-frame.png"),
    ]);
    expect(plan.args).toContain("--frame");
    expect(plan.args).toContain("42");
    expect(plan.args).toContain("--concurrency");
    expect(plan.args).toContain(RUNTIME_GUARDS.vercel.concurrency);
    expect(plan.args).toContain("--gl");
    expect(plan.args).toContain("swangle");
    expect(plan.args).toContain("--timeout");
    expect(plan.args).toContain(String(RUNTIME_GUARDS.vercel.frameTimeoutMs));
    expect(plan.outputRelativePath).toBe("images/demo-frame.png");
  });

  test("validates still frame and output path at the boundary", async () => {
    const root = "/tmp/workspace";

    await expect(
      buildStillPlan(parseArgs(["still", "--composition", "../Demo", "--frame", "1"], root)),
    ).rejects.toThrow("Composition id");
    await expect(buildStillPlan(parseArgs(["still", "--composition", "Demo"], root))).rejects.toThrow("--frame");
    await expect(buildStillPlan(parseArgs(["still", "--composition", "Demo", "--frame", "-1"], root))).rejects.toThrow(
      "--frame",
    );
    await expect(
      buildStillPlan(parseArgs(["still", "--composition", "Demo", "--frame", "1", "--out", "../frame.png"], root)),
    ).rejects.toThrow("inside");
    await expect(
      buildStillPlan(parseArgs(["still", "--composition", "Demo", "--frame", "1", "--out", "images/frame.jpg"], root)),
    ).rejects.toThrow(".png");
  });

  test("usage string documents the still subcommand", () => {
    expect(RENDER_VIDEO_USAGE).toContain("<doctor|init|render|still>");
    expect(RENDER_VIDEO_USAGE).toContain("still --composition Demo --frame 42");
    expect(() => parseArgs(["wat"], "/tmp/workspace")).toThrow(RENDER_VIDEO_USAGE);
  });

  test("passes only render-safe environment variables to Remotion subprocesses", () => {
    const env = buildRenderEnv({
      ANTHROPIC_API_KEY: "sk-ant-test",
      DATABASE_URL: "postgres://secret",
      PATH: "/usr/bin",
      REMOTION_PUBLIC_LICENSE_KEY: "public-licence-test",
      VERCEL_TOKEN: "vercel-secret",
    });

    expect(env).toEqual({
      PATH: "/usr/bin",
      REMOTION_PUBLIC_LICENSE_KEY: "public-licence-test",
    });
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env).not.toHaveProperty("DATABASE_URL");
    expect(env).not.toHaveProperty("VERCEL_TOKEN");
  });

  test("detects runtime profiles from os-release content", async () => {
    const root = await tempRoot();
    const osRelease = join(root, "os-release");

    await writeFile(osRelease, 'NAME="Amazon Linux"\nVERSION_ID="2023"\n');
    expect(await detectRuntimeProfile(osRelease)).toBe("vercel");
    await writeFile(osRelease, 'NAME="Ubuntu"\n');
    expect(await detectRuntimeProfile(osRelease)).toBe("droplet");
    await rm(osRelease);
    expect(await detectRuntimeProfile(osRelease)).toBe("host");
  });

  test("initializes the bundled template and detects remote asset URLs", async () => {
    const root = await tempRoot();
    const { projectDir } = await initRemotionProject(root);

    expect(await readFile(join(projectDir, "package.json"), "utf-8")).toContain("@remotion/cli");
    // The env key wins; the template's fallback is this edition's instance key (none in the public copy).
    const config = await readFile(join(projectDir, "remotion.config.mjs"), "utf-8");
    expect(config).toContain("process.env.REMOTION_PUBLIC_LICENSE_KEY ??");
    const fallback = /process\.env\.REMOTION_PUBLIC_LICENSE_KEY \?\? "([^"]+)"/.exec(config)?.[1] ?? null;
    expect(fallback).toBe(instanceDefaults.remotionPublicLicenseKey);
    expect(await scanForRemoteAssetUrls(projectDir)).toEqual([]);

    await writeFile(join(projectDir, "src/Remote.tsx"), 'export const url = "https://example.test/a.png";');
    expect(await scanForRemoteAssetUrls(projectDir)).toEqual(["src/Remote.tsx"]);
  });

  test("pins the pre-baked toolchain paths and render command contracts", () => {
    expect(PREBAKED_REMOTION_TEMPLATE_DIR).toBe("/opt/somic-remotion/template");
    expect(PREBAKED_REMOTION_TEMPLATE_NODE_MODULES).toBe("/opt/somic-remotion/template/node_modules");
    expect(PREBAKED_REMOTION_CHROME_EXECUTABLE).toBe(
      "/opt/somic-remotion/template/node_modules/.remotion/chrome-headless-shell/linux64/chrome-headless-shell-linux64/headless_shell",
    );
    expect(REMOTION_RENDER_COMMAND).toBe("remotionb");
    expect(VERCEL_TOOLCHAIN_MISSING_MESSAGE).toContain("snapshot rebuild");
  });

  test("pre-baked paths stay equal to the snapshot manifest constants", async () => {
    // render-video.ts runs standalone in sandboxes and cannot import the
    // manifest; this cross-check is the drift guard between the two.
    const manifest = await import("../../../sandbox/image/manifest.ts");
    expect(PREBAKED_REMOTION_TEMPLATE_DIR).toBe(manifest.SANDBOX_REMOTION_TEMPLATE_DIR);
    expect(PREBAKED_REMOTION_CHROME_EXECUTABLE).toBe(manifest.SANDBOX_REMOTION_CHROME_EXECUTABLE);
  });

  test("pins the droplet chrome apt package list and typed broker self-heal operation", () => {
    // Ubuntu 24.04 list from remotion.dev/docs/miscellaneous/linux-dependencies
    // (DEFAULT_RUNTIME_IMAGE_SLUG is ubuntu-24-04-x64, hence libasound2t64).
    expect(DROPLET_CHROME_APT_PACKAGES).toEqual([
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
    ]);
    expect(DROPLET_CHROME_PROVISION_OPERATION).toEqual({
      kind: "install",
      packages: DROPLET_CHROME_APT_PACKAGES,
    });
    expect(DROPLET_CHROME_SELF_HEAL_INSTRUCTION).toContain("app_runtime_provision");
    expect(DROPLET_CHROME_SELF_HEAL_INSTRUCTION).toContain(JSON.stringify(DROPLET_CHROME_PROVISION_OPERATION));
    expect(DROPLET_CHROME_SELF_HEAL_INSTRUCTION).not.toContain("sudo");
  });

  test("all provider copies keep the brokered Remotion contract in parity", async () => {
    const scripts = await Promise.all(SCRIPT_COPY_PATHS.map((path) => readFile(join(WORKER_ROOT, path), "utf-8")));
    expect(new Set(scripts).size).toBe(1);

    const skills = await Promise.all(SKILL_COPY_PATHS.map((path) => readFile(join(WORKER_ROOT, path), "utf-8")));
    const normalizeProviderPath = (source: string) =>
      source.replaceAll(/\/\.(?:claude|codex|opencode)\/skills\/remotion-video/g, "/.provider/skills/remotion-video");
    expect(new Set(skills.map(normalizeProviderPath)).size).toBe(1);
    for (const source of [...scripts, ...skills]) {
      expect(source).not.toContain("awesomic-setup");
      expect(source).not.toContain("sudo -n");
    }
    for (const skill of skills) {
      expect(skill).not.toContain("## Gate First");
      expect(skill).not.toContain("Before rendering, run:");
      expect(skill.indexOf(" init\n")).toBeGreaterThan(-1);
      expect(skill.indexOf(" doctor\n")).toBeGreaterThan(skill.indexOf(" init\n"));
      expect(skill).toContain("Only if `doctor` reports that the Video Studio app gate is disabled");
      expect(skill).toContain("SOMIC_AGENT_CAPABILITY_ROOT");
    }
  });

  test("creates and cleans an exclusive workspace-local temp directory for the render child", async () => {
    const root = await tempRoot();
    const fakeBin = join(root, "fake-bin");
    const fakeBunx = join(fakeBin, "bunx");
    const output = join(root, "videos", "temp-proof.mp4");
    await writeGate(root, [REMOTION_VIDEO_APP_SLUG]);
    await mkdir(fakeBin, { recursive: true });
    await mkdir(join(root, "remotion", "node_modules"), { recursive: true });
    await writeFile(
      fakeBunx,
      '#!/bin/sh\n[ -d "$TMPDIR" ] || exit 91\n[ "$TMPDIR" = "$TMP" ] || exit 92\n[ "$TMPDIR" = "$TEMP" ] || exit 93\nprintf "%s" "$TMPDIR" > "$5"\n',
    );
    await chmod(fakeBunx, 0o755);

    const wrapper = join(WORKER_ROOT, "src/agent/capabilities/skills/remotion-video/render-video.ts");
    const child = Bun.spawn(
      [
        process.execPath,
        wrapper,
        "render",
        "--composition",
        "Demo",
        "--out",
        "videos/temp-proof.mp4",
        "--profile",
        "host",
      ],
      {
        cwd: root,
        env: { PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}` },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);

    expect(exitCode, stderr).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ ok: true, output_path: "videos/temp-proof.mp4" });
    const renderTempRoot = await readFile(output, "utf-8");
    expect(renderTempRoot).toStartWith(join(await realpath(root), "remotion", ".tmp-render-"));
    expect(await Bun.file(renderTempRoot).exists()).toBe(false);
  });

  test("ensureDependencies is a no-op when node_modules already exists", async () => {
    const root = await tempRoot();
    const projectDir = join(root, "remotion");
    await mkdir(join(projectDir, "node_modules"), { recursive: true });
    let installs = 0;

    await ensureDependencies(projectDir, "host", {
      installer: async () => {
        installs += 1;
      },
    });

    expect(installs).toBe(0);
    expect((await lstat(join(projectDir, "node_modules"))).isSymbolicLink()).toBe(false);
  });

  test("ensureDependencies symlinks the pre-baked template node_modules instead of copying", async () => {
    const root = await tempRoot();
    const projectDir = join(root, "remotion");
    const prebaked = join(root, "opt/somic-remotion/template/node_modules");
    await mkdir(projectDir, { recursive: true });
    await mkdir(prebaked, { recursive: true });
    await writeFile(join(prebaked, "marker.txt"), "prebaked");
    let installs = 0;

    await ensureDependencies(projectDir, "vercel", {
      prebakedNodeModules: prebaked,
      installer: async () => {
        installs += 1;
      },
    });

    expect(installs).toBe(0);
    const linkPath = join(projectDir, "node_modules");
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
    expect(await readlink(linkPath)).toBe(prebaked);
    expect(await readFile(join(linkPath, "marker.txt"), "utf-8")).toBe("prebaked");
  });

  test("ensureDependencies fails fast on vercel when the pre-baked toolchain is missing", async () => {
    const root = await tempRoot();
    const projectDir = join(root, "remotion");
    await mkdir(projectDir, { recursive: true });

    await expect(
      ensureDependencies(projectDir, "vercel", {
        prebakedNodeModules: join(root, "missing/node_modules"),
        installer: async () => {
          throw new Error("installer must not run on vercel");
        },
      }),
    ).rejects.toThrow(VERCEL_TOOLCHAIN_MISSING_MESSAGE);
  });

  test("ensureDependencies falls back to bun install on droplet/host profiles", async () => {
    const root = await tempRoot();
    const projectDir = join(root, "remotion");
    await mkdir(projectDir, { recursive: true });
    const installed: string[] = [];

    await ensureDependencies(projectDir, "droplet", {
      prebakedNodeModules: join(root, "missing/node_modules"),
      installer: async (dir) => void installed.push(dir),
    });

    expect(installed).toEqual([projectDir]);
  });

  test("buildRenderEnvWithBrowser injects the pre-baked chrome only when no browser is configured", async () => {
    const root = await tempRoot();
    const chrome = join(root, "chrome-headless-shell");
    await writeFile(chrome, "");

    const injected = await buildRenderEnvWithBrowser({ PATH: "/usr/bin" }, chrome);
    expect(injected.REMOTION_BROWSER_EXECUTABLE).toBe(chrome);

    const explicit = await buildRenderEnvWithBrowser({ PATH: "/usr/bin", CHROME_EXECUTABLE: "/custom/chrome" }, chrome);
    expect(explicit.CHROME_EXECUTABLE).toBe("/custom/chrome");
    expect(explicit).not.toHaveProperty("REMOTION_BROWSER_EXECUTABLE");

    const missing = await buildRenderEnvWithBrowser({ PATH: "/usr/bin" }, join(root, "not-there"));
    expect(missing).not.toHaveProperty("REMOTION_BROWSER_EXECUTABLE");
  });

  test("doctor report adds toolchain diagnostics while keeping the legacy shape", async () => {
    const root = await tempRoot();
    await writeGate(root, [REMOTION_VIDEO_APP_SLUG]);

    const droplet = await buildDoctorReport(root, {
      profile: "droplet",
      env: { PATH: "/usr/bin" },
      prebakedNodeModules: join(root, "missing/node_modules"),
      prebakedChrome: join(root, "missing/chrome"),
    });
    expect(droplet).toMatchObject({
      ok: true,
      app_slug: REMOTION_VIDEO_APP_SLUG,
      gate_file: REMOTION_VIDEO_WORKSPACE_APPS_FILE,
      message: null,
    });
    expect(droplet.toolchain).toEqual({
      profile: "droplet",
      prebaked_template_present: false,
      chrome_executable: CHROME_RESOLUTION_REMOTION_MANAGED,
      brokered_provisioning_required: true,
    });

    const prebakedNodeModules = join(root, "opt/template/node_modules");
    const prebakedChrome = join(root, "opt/template/chrome");
    await mkdir(prebakedNodeModules, { recursive: true });
    await writeFile(prebakedChrome, "");
    const vercel = await buildDoctorReport(root, {
      profile: "vercel",
      env: { PATH: "/usr/bin" },
      prebakedNodeModules,
      prebakedChrome,
    });
    expect(vercel.toolchain).toEqual({
      profile: "vercel",
      prebaked_template_present: true,
      chrome_executable: prebakedChrome,
      brokered_provisioning_required: false,
    });

    const explicit = await buildDoctorReport(root, {
      profile: "host",
      env: { PATH: "/usr/bin", REMOTION_BROWSER_EXECUTABLE: "/custom/chrome" },
      prebakedNodeModules,
      prebakedChrome,
    });
    expect(explicit.toolchain.chrome_executable).toBe("/custom/chrome");
  });

  test("decorateRenderError appends the chrome remediation hint only for chrome-launch failures", () => {
    const chromeFailure =
      "bunx exited with 1\nchrome-headless-shell: error while loading shared libraries: libnss3.so: cannot open shared object file";
    const decorated = decorateRenderError(chromeFailure);
    expect(decorated).toContain(chromeFailure);
    expect(decorated).toContain(CHROME_LAUNCH_REMEDIATION_HINT);
    expect(CHROME_LAUNCH_REMEDIATION_HINT).toContain("doctor");
    expect(CHROME_LAUNCH_REMEDIATION_HINT).toContain(DROPLET_CHROME_SELF_HEAL_INSTRUCTION);

    expect(decorateRenderError("Failed to launch the browser process!")).toContain(CHROME_LAUNCH_REMEDIATION_HINT);

    const unrelated = "bunx exited with 1\nSyntaxError: Unexpected token";
    expect(decorateRenderError(unrelated)).toBe(unrelated);
  });
});
