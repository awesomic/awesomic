import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ResolvedAgentDevServerConfig, STATIC_SITE_DEV_COMMAND } from "@/agent/dev-server-config.ts";
import { DEFAULT_PROJECT_IGNORE } from "@/agent/project-ignore-default.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { VmUnavailableError } from "@/sandbox/project-drive-access.ts";
import {
  findRelaunchedProjectPreview,
  forgetProjectPreview,
  loadProjectDevServerConfig,
  recordProjectPreview,
  releaseRelaunchedProjectPreview,
  updateProjectDevServerConfigFile,
} from "../agent-dev-server-project-preview.ts";

const ON_DRIVE = "12121212-1212-4212-8212-121212121212";
const ELSEWHERE = "34343434-3434-4434-8434-343434343434";
const CONFIG = { devCommand: "npm run dev", host: "0.0.0.0", port: 3000 } as ResolvedAgentDevServerConfig;

function setup(options: { failCommands?: boolean } = {}) {
  const fake = createFakeProjectDriveAccess({ bootstrapped: true });
  const scripts: string[] = [];
  /** Paths each Files-mirror refresh was asked for. */
  const mirrored: string[][] = [];
  fake.state.runAsApp = async (input) => {
    scripts.push(String(input.args[2]));
    if (options.failCommands) throw new Error("vm gone");
    return { exitCode: 0, stdout: "stopped\n", stderr: "" };
  };
  configureDriveWriteThrough({
    access: fake.access,
    isProjectOnDrive: async (projectId) => projectId === ON_DRIVE,
    holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
    refreshMirror: async ({ paths }) => {
      mirrored.push([...paths]);
    },
    proxyOrigin: "https://worker.somic.test",
  });
  return { fake, scripts, mirrored };
}

afterEach(() => configureDriveWriteThrough(null));

describe("the shared project preview record", () => {
  test("a start frees a relaunched preview first, then records the chat's own command", async () => {
    const { fake, scripts } = setup();
    await releaseRelaunchedProjectPreview(ON_DRIVE);
    await recordProjectPreview(ON_DRIVE, CONFIG);
    expect(scripts).toEqual(["somic-preview-stop", "somic-preview-write"]);
    expect(fake.state.commands.at(-1)?.input.args.at(-1)).toBe(
      JSON.stringify({ command: "npm run dev", host: "0.0.0.0", port: 3000 }),
    );
  });

  test("a stop stops a relaunched preview and clears the record", async () => {
    const { scripts } = setup();
    await forgetProjectPreview(ON_DRIVE);
    expect(scripts).toEqual(["somic-preview-stop", "somic-preview-clear"]);
  });

  test("the status probe never wakes a sleeping project VM: it asks for a running one only", async () => {
    const { fake, scripts } = setup();
    const opens: Array<{ ifAwake?: boolean }> = [];
    const open = fake.access.open;
    fake.access.open = async (input) => {
      opens.push({ ifAwake: input.ifAwake });
      if (input.ifAwake) throw new VmUnavailableError();
      return open(input);
    };
    expect(await findRelaunchedProjectPreview(ON_DRIVE)).toBeNull();
    expect(opens).toEqual([{ ifAwake: true }]);
    expect(scripts).toEqual([]);
  });

  test("a project not on its VM, or no project, is never touched", async () => {
    const { scripts } = setup();
    await releaseRelaunchedProjectPreview(ELSEWHERE);
    await recordProjectPreview(null, CONFIG);
    await forgetProjectPreview(ELSEWHERE);
    expect(scripts).toEqual([]);
  });

  test("a failed record step never fails the start or the stop", async () => {
    setup({ failCommands: true });
    await releaseRelaunchedProjectPreview(ON_DRIVE);
    await recordProjectPreview(ON_DRIVE, CONFIG);
    await forgetProjectPreview(ON_DRIVE);
  });
});

describe("the preview config of a project on its Drive", () => {
  const SESSION = "56565656-5656-4565-8565-565656565656";
  const hostDirs: string[] = [];

  /** The host folder as a Drive project has it now: no copy of the project's files. */
  async function emptyHostFolder(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "drive-preview-host-"));
    hostDirs.push(dir);
    return dir;
  }

  async function onDrive(fake: ReturnType<typeof setup>["fake"], files: Record<string, string>) {
    const lease = await fake.access.open({ projectId: ON_DRIVE, reason: "files_write" });
    for (const [path, text] of Object.entries(files)) await lease.writeFile(path, new TextEncoder().encode(text));
    await lease.release();
  }

  afterEach(async () => {
    await Promise.all(hostDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  test("only index.html on the Drive is a static site, not `bun install`", async () => {
    const { fake } = setup();
    await onDrive(fake, { "index.html": "<h1>hi</h1>" });
    const config = await loadProjectDevServerConfig(ON_DRIVE, await emptyHostFolder(), SESSION);
    expect(config.installCommand).toBeNull();
    expect(config.devCommand).toBe(STATIC_SITE_DEV_COMMAND);
    // index.html is only checked for existence: a 20 MB site is never read for a status poll.
    expect(fake.state.readBatches.at(-1)).toEqual(["somic.runtime.json", "package.json"]);
    expect(fake.state.openLeases).toBe(0);
  });

  test("no index.html on the Drive is no static site", async () => {
    const { fake } = setup();
    await onDrive(fake, { "notes.md": "x" });
    const config = await loadProjectDevServerConfig(ON_DRIVE, await emptyHostFolder(), SESSION);
    expect(config.devCommand).not.toBe(STATIC_SITE_DEV_COMMAND);
    expect(fake.state.readBatches.flat()).not.toContain("index.html");
  });

  test("a start-only package.json on the Drive runs its start script", async () => {
    const { fake } = setup();
    await onDrive(fake, {
      "package.json": JSON.stringify({ scripts: { start: "node server.js" } }),
      "index.html": "x",
    });
    const config = await loadProjectDevServerConfig(ON_DRIVE, await emptyHostFolder(), SESSION);
    expect(config.installCommand).toBe("bun install");
    expect(config.devCommand).toBe("bun run start");
  });

  test("the app config on the Drive wins over package.json and index.html", async () => {
    const { fake } = setup();
    await onDrive(fake, {
      "somic.runtime.json": JSON.stringify({ dev_command: "python3 -m http.server $PORT", install_command: false }),
      "package.json": JSON.stringify({ scripts: { dev: "vite" } }),
      "index.html": "x",
    });
    const config = await loadProjectDevServerConfig(ON_DRIVE, await emptyHostFolder(), SESSION);
    expect(config.devCommand).toBe("python3 -m http.server $PORT");
    expect(config.installCommand).toBeNull();
  });

  test("a project not on its VM still reads its host folder", async () => {
    const { fake } = setup();
    const host = await emptyHostFolder();
    await writeFile(join(host, "index.html"), "<h1>host</h1>");
    const config = await loadProjectDevServerConfig(ELSEWHERE, host, SESSION);
    expect(config.devCommand).toBe(STATIC_SITE_DEV_COMMAND);
    expect(fake.state.readBatches).toEqual([]);
  });

  test("a status probe of a sleeping project never wakes its VM", async () => {
    const { fake } = setup();
    fake.state.unavailable = true;
    const config = await loadProjectDevServerConfig(ON_DRIVE, await emptyHostFolder(), SESSION, { ifAwake: true });
    expect(config.installCommand).toBe("bun install");
    expect(fake.state.openInputs.map((input) => input.ifAwake)).toEqual([true]);
  });

  test("an App-tab edit lands on the Drive and in Files, and the next start reads it", async () => {
    const { fake, mirrored } = setup();
    await onDrive(fake, {
      "somic.runtime.json": JSON.stringify({ ignore: ["tmp/"], devCommand: "old" }),
      "index.html": "x",
    });
    const host = await emptyHostFolder();
    await updateProjectDevServerConfigFile(ON_DRIVE, host, SESSION, {
      devCommand: "bun run serve",
      installCommand: null,
      previewPath: "/app",
    });

    const saved = JSON.parse(new TextDecoder().decode(fake.fileBytes(ON_DRIVE, "somic.runtime.json") ?? undefined));
    expect(saved).toEqual({
      ignore: ["tmp/"],
      dev_command: "bun run serve",
      install_command: false,
      preview_path: "/app",
    });
    expect(mirrored).toEqual([["somic.runtime.json"]]);
    expect(existsSync(join(host, "somic.runtime.json"))).toBe(false);
    expect(fake.state.openLeases).toBe(0);
    const config = await loadProjectDevServerConfig(ON_DRIVE, host, SESSION);
    expect(config).toMatchObject({ devCommand: "bun run serve", installCommand: null, previewPath: "/app" });
  });

  test("editing only the dev command of a static site keeps install off, so the preview still starts", async () => {
    const { fake } = setup();
    await onDrive(fake, { "index.html": "<h1>hi</h1>" });
    const host = await emptyHostFolder();
    await updateProjectDevServerConfigFile(ON_DRIVE, host, SESSION, { devCommand: "bunx serve -l $PORT" });
    const saved = JSON.parse(new TextDecoder().decode(fake.fileBytes(ON_DRIVE, "somic.runtime.json") ?? undefined));
    expect(saved.ignore).toEqual([...DEFAULT_PROJECT_IGNORE]);
    const config = await loadProjectDevServerConfig(ON_DRIVE, host, SESSION);
    expect(config).toMatchObject({ devCommand: "bunx serve -l $PORT", installCommand: null });
  });

  test("an invalid edit writes nothing to the Drive", async () => {
    const { fake, mirrored } = setup();
    await onDrive(fake, { "somic.runtime.json": "{}" });
    await expect(
      updateProjectDevServerConfigFile(ON_DRIVE, await emptyHostFolder(), SESSION, { devCommand: 42 }),
    ).rejects.toThrow("dev_command must be a string");
    expect(new TextDecoder().decode(fake.fileBytes(ON_DRIVE, "somic.runtime.json") ?? undefined)).toBe("{}");
    expect(mirrored).toEqual([]);
  });

  test("an edit of a project not on its VM still writes its host folder", async () => {
    const { fake } = setup();
    const host = await emptyHostFolder();
    await updateProjectDevServerConfigFile(ELSEWHERE, host, SESSION, { devCommand: "bun run serve" });
    expect(JSON.parse(await readFile(join(host, "somic.runtime.json"), "utf-8"))).toEqual({
      ignore: [...DEFAULT_PROJECT_IGNORE],
      dev_command: "bun run serve",
    });
    expect(fake.state.openInputs).toEqual([]);
  });
});
