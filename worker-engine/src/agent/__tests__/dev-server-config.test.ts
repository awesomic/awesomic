import { describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_DEV_SERVER_CWD_BUSY_CODE, AgentDevServerManager } from "../dev-server.ts";
import {
  configFromPackageJson,
  DEV_SERVER_CONFIG_FILE,
  deriveDevServerPort,
  loadAgentDevServerConfig,
  parseAgentDevServerConfig,
  patchRuntimeConfigText,
  STATIC_SITE_DEV_COMMAND,
  updateAgentDevServerConfig,
  updateAgentDevServerDevCommand,
  updateAgentDevServerPreviewPath,
} from "../dev-server-config.ts";
import { AgentDevServerCwdOwnership, defaultAgentDevServerCwdOwnership } from "../dev-server-cwd-ownership.ts";
import { DEFAULT_PROJECT_IGNORE } from "../project-ignore-default.ts";

describe("dev-server-config", () => {
  test("parses nested somic.runtime.json app settings", () => {
    const config = parseAgentDevServerConfig({
      app: {
        install_command: false,
        setup_commands: [{ name: "migrate", command: "php artisan migrate --force" }],
        dev_command: "bun run api",
        port: "5100",
        host: "0.0.0.0",
        health_path: "/healthz",
        preview_path: "/dashboard",
        services: [
          {
            name: "mysql",
            start_command: "docker compose up -d mysql",
            ready_command: "docker compose exec -T mysql mysqladmin ping -h 127.0.0.1 -uroot -proot",
            stop_command: "docker compose stop mysql",
          },
        ],
        verify_commands: [{ name: "login-page", command: "curl -fsS $SOMIC_DEV_SERVER_URL/login" }],
      },
    });

    expect(config).toMatchObject({
      installCommand: null,
      setupCommands: [{ name: "migrate", command: "php artisan migrate --force" }],
      devCommand: "bun run api",
      port: 5100,
      host: "127.0.0.1",
      healthPath: "/healthz",
      previewPath: "/dashboard",
      services: [
        {
          name: "mysql",
          startCommand: "docker compose up -d mysql",
          readyCommand: "docker compose exec -T mysql mysqladmin ping -h 127.0.0.1 -uroot -proot",
          stopCommand: "docker compose stop mysql",
        },
      ],
      verifyCommands: [{ name: "login-page", command: "curl -fsS $SOMIC_DEV_SERVER_URL/login" }],
    });
  });

  test("parses Marketplace-style Laravel Docker/Mix runtime settings", () => {
    const config = parseAgentDevServerConfig({
      app: {
        installCommand: false,
        services: [
          {
            name: "marketplace-stack",
            startCommand: "docker compose up -d",
            readyCommand: "docker compose exec -T php-main php artisan --version",
            stopCommand: "docker compose stop",
          },
        ],
        setupCommands: [{ name: "migrate", command: "docker compose exec -T php-main php artisan migrate --force" }],
        devCommand:
          'docker compose exec -T php-main sh -c "npx mix watch --hot -- --host 0.0.0.0 --port 8081 --watch-options-poll=1000"',
        verifyCommands: [{ name: "homepage", command: "curl -fsS $SOMIC_DEV_SERVER_URL" }],
        port: 8081,
        host: "0.0.0.0",
        healthPath: "/",
        previewPath: "/",
      },
    });

    expect(config).toMatchObject({
      installCommand: null,
      services: [
        {
          name: "marketplace-stack",
          startCommand: "docker compose up -d",
          readyCommand: "docker compose exec -T php-main php artisan --version",
          stopCommand: "docker compose stop",
        },
      ],
      setupCommands: [{ name: "migrate", command: "docker compose exec -T php-main php artisan migrate --force" }],
      devCommand:
        'docker compose exec -T php-main sh -c "npx mix watch --hot -- --host 0.0.0.0 --port 8081 --watch-options-poll=1000"',
      verifyCommands: [{ name: "homepage", command: "curl -fsS $SOMIC_DEV_SERVER_URL" }],
      port: 8081,
      host: "127.0.0.1",
      healthPath: "/",
      previewPath: "/",
    });
  });

  test("derives a stable local port when config omits one", () => {
    const first = deriveDevServerPort("11111111-2222-3333-4444-555555555555");
    const second = deriveDevServerPort("11111111-2222-3333-4444-555555555555");
    expect(first).toBe(second);
    expect(first).toBeGreaterThanOrEqual(43_000);
    expect(first).toBeLessThan(45_000);
  });

  test("rejects multiline shell commands", () => {
    expect(() => parseAgentDevServerConfig({ app: { devCommand: "bun run dev\nrm -rf ." } })).toThrow(/single-line/);
  });

  test("rejects service commands that use docker compose down", () => {
    expect(() =>
      parseAgentDevServerConfig({
        app: {
          services: [
            {
              name: "mysql",
              start_command: "docker compose down -v",
            },
          ],
        },
      }),
    ).toThrow(/must not use docker compose down/);

    expect(() =>
      parseAgentDevServerConfig({
        app: {
          services: [
            {
              name: "mysql",
              start_command: "docker compose down --volumes",
            },
          ],
        },
      }),
    ).toThrow(/must not use docker compose down/);

    expect(() =>
      parseAgentDevServerConfig({
        app: {
          services: [
            {
              name: "mysql",
              start_command: "docker compose down",
            },
          ],
        },
      }),
    ).toThrow(/must not use docker compose down/);
  });

  test("rejects unsafe setup and verify commands", () => {
    expect(() =>
      parseAgentDevServerConfig({
        app: {
          setupCommands: [{ name: "reset", command: "docker compose down -v" }],
        },
      }),
    ).toThrow(/must not use docker compose down/);

    expect(() =>
      parseAgentDevServerConfig({
        app: {
          verifyCommands: [{ name: "bad name", command: "curl -fsS http://127.0.0.1" }],
        },
      }),
    ).toThrow(/letters, numbers, dots, underscores, or dashes/);
  });

  test("falls back to package.json dev script when runtime config is absent", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-config-"));
    await writeFile(join(cwd, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }), "utf-8");

    const config = await loadAgentDevServerConfig(cwd, "session-for-package");

    expect(config.devCommand).toBe("bun run dev -- --host $HOST --port $PORT");
    expect(config.installCommand).toBe("bun install");
    expect(config.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
  });

  test("detects package.json start when dev is unavailable", () => {
    expect(configFromPackageJson({ scripts: { start: "bun src/server.ts" } })).toEqual({
      installCommand: "bun install",
      devCommand: "bun run start",
    });
  });

  test("serves a static site (index.html, no package.json) instead of running bun install", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "somic-static-"));
    await writeFile(join(cwd, "index.html"), "<!doctype html><title>hi</title>", "utf-8");

    const config = await loadAgentDevServerConfig(cwd, "session-static");

    // No install (nothing to install) and the Bun static server, not `bun install`.
    expect(config.installCommand).toBeNull();
    expect(config.devCommand).toBe(STATIC_SITE_DEV_COMMAND);
    expect(config.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
  });

  test("package.json dev script wins over a static index.html (not treated as static)", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "somic-static-vs-pkg-"));
    await writeFile(join(cwd, "index.html"), "<!doctype html>", "utf-8");
    await writeFile(join(cwd, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }), "utf-8");

    const config = await loadAgentDevServerConfig(cwd, "session-static-pkg");

    expect(config.installCommand).toBe("bun install");
    expect(config.devCommand).toBe("bun run dev -- --host $HOST --port $PORT");
  });

  test("keeps the default bun install when there is no runtime config, package.json, or index.html", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "somic-empty-"));

    const config = await loadAgentDevServerConfig(cwd, "session-empty");

    expect(config.installCommand).toBe("bun install");
    expect(config.devCommand).toBe("bun run dev -- --host $HOST --port $PORT");
  });

  describe("an ignore-only somic.runtime.json is not an app config", () => {
    const ignoreOnly = JSON.stringify({ ignore: ["node_modules/", ".next/"] });

    test("index.html still starts as a static site", async () => {
      const cwd = await mkdtemp(join(tmpdir(), "somic-ignore-static-"));
      await writeFile(join(cwd, "index.html"), "<!doctype html>", "utf-8");
      await writeFile(join(cwd, "somic.runtime.json"), ignoreOnly, "utf-8");

      const config = await loadAgentDevServerConfig(cwd, "session-ignore-static");

      expect(config.installCommand).toBeNull();
      expect(config.devCommand).toBe(STATIC_SITE_DEV_COMMAND);
    });

    test("a start-only package.json still runs bun run start", async () => {
      const cwd = await mkdtemp(join(tmpdir(), "somic-ignore-start-"));
      await writeFile(join(cwd, "package.json"), JSON.stringify({ scripts: { start: "node server.js" } }), "utf-8");
      await writeFile(join(cwd, "somic.runtime.json"), ignoreOnly, "utf-8");

      const config = await loadAgentDevServerConfig(cwd, "session-ignore-start");

      expect(config.devCommand).toBe("bun run start");
    });

    test("a config with app fields beside ignore still wins over package.json and index.html", async () => {
      const cwd = await mkdtemp(join(tmpdir(), "somic-ignore-app-"));
      await writeFile(join(cwd, "index.html"), "<!doctype html>", "utf-8");
      await writeFile(join(cwd, "package.json"), JSON.stringify({ scripts: { start: "node server.js" } }), "utf-8");
      await writeFile(
        join(cwd, "somic.runtime.json"),
        JSON.stringify({ ignore: ["node_modules/"], devCommand: "bun run serve" }),
        "utf-8",
      );

      const config = await loadAgentDevServerConfig(cwd, "session-ignore-app");

      expect(config.devCommand).toBe("bun run serve");
      expect(config.installCommand).toBe("bun install");
    });
  });

  test("STATIC_SITE_DEV_COMMAND is a self-contained Bun static server reading $HOST/$PORT from argv[1]/[2]", () => {
    // No package.json / python / `serve` dependency; `bun -e` shifts argv down by
    // one (no script path), so host=argv[1], port=argv[2].
    expect(STATIC_SITE_DEV_COMMAND).toStartWith("bun -e");
    expect(STATIC_SITE_DEV_COMMAND).toContain("Bun.serve");
    expect(STATIC_SITE_DEV_COMMAND).toContain("index.html");
    expect(STATIC_SITE_DEV_COMMAND).toContain("process.argv[1]");
    expect(STATIC_SITE_DEV_COMMAND).toContain("process.argv[2]");
    expect(STATIC_SITE_DEV_COMMAND.endsWith("$HOST $PORT")).toBe(true);
    expect(STATIC_SITE_DEV_COMMAND).not.toContain("bun install");
    expect(STATIC_SITE_DEV_COMMAND).toContain("Buffer.allocUnsafe(65536)");
    expect(STATIC_SITE_DEV_COMMAND).not.toContain("f.readFile()");
  });

  test("STATIC_SITE_DEV_COMMAND actually binds the given $HOST/$PORT and serves index.html (real spawn)", async () => {
    // Regression for the argv off-by-one: spawn EXACTLY as dev-server.ts does —
    // `sh -lc "set -e; exec <devCommand>"` with HOST/PORT env — and prove the
    // server binds the port we asked for (not the hardcoded 3000 fallback).
    const cwd = await mkdtemp(join(tmpdir(), "somic-static-serve-"));
    await writeFile(join(cwd, "index.html"), "<!doctype html><h1>STATIC OK</h1>", "utf-8");
    const host = "127.0.0.1";
    const probe = Bun.serve({ port: 0, fetch: () => new Response("x") }); // OS-assigned free port
    const port = probe.port;
    probe.stop(true);

    const proc = Bun.spawn(["/bin/sh", "-lc", `set -e\nexec ${STATIC_SITE_DEV_COMMAND}`], {
      cwd,
      env: { ...process.env, HOST: host, PORT: String(port) },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      let body: string | null = null;
      for (let i = 0; i < 50 && body === null; i++) {
        try {
          const res = await fetch(`http://${host}:${port}/`);
          if (res.ok) body = await res.text();
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      expect(body).toContain("STATIC OK");
    } finally {
      proc.kill();
      await proc.exited;
    }
  }, 15_000);

  test("STATIC_SITE_DEV_COMMAND serves only public static assets from an isolated document root", async () => {
    const base = await mkdtemp(join(tmpdir(), "somic-static-boundary-"));
    const cwd = join(base, "workspace");
    await mkdir(join(cwd, "assets"), { recursive: true });
    await mkdir(join(cwd, "images"), { recursive: true });
    await mkdir(join(cwd, "scripts"), { recursive: true });
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(
      join(cwd, "index.html"),
      '<!doctype html><link rel="stylesheet" href="/assets/site.css"><img src="/images/hero.png">',
      "utf-8",
    );
    await writeFile(join(cwd, "assets", "site.css"), "body { color: red; }", "utf-8");
    await writeFile(join(cwd, "images", "hero.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(join(cwd, "scripts", "app.js"), "console.log('public')", "utf-8");
    const multiChunkAsset = Buffer.alloc(256 * 1024, 0x5a);
    await writeFile(join(cwd, "assets", "multi-chunk.wasm"), multiChunkAsset);

    await writeFile(join(cwd, "brief.md"), "PRIVATE BRIEF", "utf-8");
    await writeFile(join(cwd, "AGENTS.md"), "PRIVATE AGENT INSTRUCTIONS", "utf-8");
    await writeFile(join(cwd, ".env"), "NON_SECRET_FIXTURE=private", "utf-8");
    await writeFile(join(cwd, "somic.runtime.json"), '{"private":"metadata"}', "utf-8");
    await writeFile(join(cwd, "customer-export.json"), '{"private":"customer data"}', "utf-8");
    await writeFile(join(cwd, "notes.txt"), "PRIVATE NOTES", "utf-8");
    await writeFile(join(cwd, "invoice.pdf"), "PRIVATE PDF", "utf-8");
    await writeFile(join(cwd, "src", "server.js"), "PRIVATE SOURCE", "utf-8");
    const outside = join(base, "outside.txt");
    await writeFile(outside, "OUTSIDE DOCUMENT ROOT", "utf-8");
    await symlink(outside, join(cwd, "public-alias.txt"));
    const outsideDirectory = join(base, "outside-directory");
    await mkdir(outsideDirectory);
    await writeFile(join(outsideDirectory, "nested.txt"), "OUTSIDE VIA DIRECTORY SYMLINK", "utf-8");
    await symlink(outsideDirectory, join(cwd, "public-directory-alias"));

    const host = "127.0.0.1";
    const probe = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const port = probe.port;
    probe.stop(true);
    const proc = Bun.spawn(["/bin/sh", "-lc", `set -e\nexec ${STATIC_SITE_DEV_COMMAND}`], {
      cwd,
      env: { ...process.env, HOST: host, PORT: String(port) },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      for (let i = 0; i < 50; i++) {
        try {
          if ((await fetch(`http://${host}:${port}/`)).ok) break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }

      for (const path of ["/", "/assets/site.css", "/images/hero.png", "/scripts/app.js"]) {
        expect((await fetch(`http://${host}:${port}${path}`)).status, path).toBe(200);
      }
      const streamed = await fetch(`http://${host}:${port}/assets/multi-chunk.wasm`);
      expect(streamed.status).toBe(200);
      expect(Buffer.from(await streamed.arrayBuffer())).toEqual(multiChunkAsset);
      for (const path of [
        "/brief.md",
        "/AGENTS.md",
        "/.env",
        "/somic.runtime.json",
        "/customer-export.json",
        "/notes.txt",
        "/invoice.pdf",
        "/src/server.js",
        "/public-alias.txt",
        "/public-directory-alias/nested.txt",
      ]) {
        expect((await fetch(`http://${host}:${port}${path}`)).status, path).toBe(404);
      }
    } finally {
      proc.kill();
      await proc.exited;
    }
  }, 15_000);
});

describe("updateAgentDevServerDevCommand", () => {
  async function tempCwd(): Promise<string> {
    return mkdtemp(join(tmpdir(), "studio-dev-command-"));
  }

  async function readConfigFile(cwd: string): Promise<unknown> {
    return JSON.parse(await readFile(join(cwd, DEV_SERVER_CONFIG_FILE), "utf-8"));
  }

  test("creates somic.runtime.json when absent and round-trips through the loader", async () => {
    const cwd = await tempCwd();

    const config = await updateAgentDevServerDevCommand(cwd, "bun run start -- --port $PORT");

    expect(config.devCommand).toBe("bun run start -- --port $PORT");
    expect(await readConfigFile(cwd)).toEqual({
      ignore: [...DEFAULT_PROJECT_IGNORE],
      dev_command: "bun run start -- --port $PORT",
    });
    const loaded = await loadAgentDevServerConfig(cwd, "session-a");
    expect(loaded.devCommand).toBe("bun run start -- --port $PORT");
  });

  test("creates the workspace directory when it does not exist yet", async () => {
    const cwd = join(await tempCwd(), "missing", "workspace");

    const config = await updateAgentDevServerDevCommand(cwd, "bun run dev");

    expect(config.devCommand).toBe("bun run dev");
    expect(await readConfigFile(cwd)).toEqual({ ignore: [...DEFAULT_PROJECT_IGNORE], dev_command: "bun run dev" });
  });

  test("a new config starts with the default ignore list; an existing one never gains it", () => {
    const created = JSON.parse(patchRuntimeConfigText(null, { devCommand: "bun run dev" }).text);
    expect(created).toEqual({ ignore: [...DEFAULT_PROJECT_IGNORE], dev_command: "bun run dev" });
    expect(JSON.parse(patchRuntimeConfigText(null, { previewPath: "/app" }).text).ignore).toEqual([
      ...DEFAULT_PROJECT_IGNORE,
    ]);

    for (const existing of [
      {},
      { dev_command: "old" },
      { ignore: ["tmp/"], dev_command: "old" },
      { ignore: ".gitignore" },
      { runtime: { dev_command: "old" } },
    ]) {
      const patched = JSON.parse(patchRuntimeConfigText(JSON.stringify(existing), { devCommand: "bun run dev" }).text);
      expect(patched.ignore).toEqual((existing as { ignore?: unknown }).ignore);
    }
    for (const unreadable of ["", "{not json"]) {
      expect(() => patchRuntimeConfigText(unreadable, { devCommand: "bun run dev" })).toThrow();
    }
  });

  test("an existing config keeps its own ignore list byte for byte", async () => {
    const cwd = await tempCwd();
    await writeFile(
      join(cwd, DEV_SERVER_CONFIG_FILE),
      JSON.stringify({ ignore: ["tmp/", "!tmp/keep"], dev_command: "bun run dev" }),
      "utf-8",
    );
    await updateAgentDevServerPreviewPath(cwd, "/app");
    expect(await readConfigFile(cwd)).toEqual({
      ignore: ["tmp/", "!tmp/keep"],
      dev_command: "bun run dev",
      preview_path: "/app",
    });
  });

  test("preserves sibling fields in a flat config file", async () => {
    const cwd = await tempCwd();
    await writeFile(
      join(cwd, DEV_SERVER_CONFIG_FILE),
      JSON.stringify({ dev_command: "bun run dev", port: 5100, health_path: "/healthz" }),
      "utf-8",
    );

    await updateAgentDevServerDevCommand(cwd, "bun run api");

    expect(await readConfigFile(cwd)).toEqual({ dev_command: "bun run api", port: 5100, health_path: "/healthz" });
  });

  test("writes into the nested app object and drops devCommand/command aliases so the edit wins", async () => {
    const cwd = await tempCwd();
    await writeFile(
      join(cwd, DEV_SERVER_CONFIG_FILE),
      JSON.stringify({ app: { devCommand: "old dev", command: "older", port: 8081 } }),
      "utf-8",
    );

    const config = await updateAgentDevServerDevCommand(cwd, "php artisan serve --port $PORT");

    expect(config.devCommand).toBe("php artisan serve --port $PORT");
    expect(await readConfigFile(cwd)).toEqual({
      app: { dev_command: "php artisan serve --port $PORT", port: 8081 },
    });
    const loaded = await loadAgentDevServerConfig(cwd, "session-b");
    expect(loaded.devCommand).toBe("php artisan serve --port $PORT");
    expect(loaded.port).toBe(8081);
  });

  test("targets the first non-null nested key the parser would read", async () => {
    const cwd = await tempCwd();
    await writeFile(
      join(cwd, DEV_SERVER_CONFIG_FILE),
      JSON.stringify({ app: null, runtime: { dev_command: "old", port: 9000 } }),
      "utf-8",
    );

    await updateAgentDevServerDevCommand(cwd, "bun run web");

    expect(await readConfigFile(cwd)).toEqual({ app: null, runtime: { dev_command: "bun run web", port: 9000 } });
    expect((await loadAgentDevServerConfig(cwd, "session-c")).devCommand).toBe("bun run web");
  });

  test("falls back to the top level when the nested key is not an object, matching the parser", async () => {
    const cwd = await tempCwd();
    await writeFile(join(cwd, DEV_SERVER_CONFIG_FILE), JSON.stringify({ app: "not-a-config" }), "utf-8");

    await updateAgentDevServerDevCommand(cwd, "bun run dev");

    expect(await readConfigFile(cwd)).toEqual({ app: "not-a-config", dev_command: "bun run dev" });
    expect((await loadAgentDevServerConfig(cwd, "session-d")).devCommand).toBe("bun run dev");
  });

  test("replaces array roots and array nested slots with objects the parser can read", async () => {
    const arrayRootCwd = await tempCwd();
    await writeFile(join(arrayRootCwd, DEV_SERVER_CONFIG_FILE), JSON.stringify(["junk"]), "utf-8");
    await updateAgentDevServerDevCommand(arrayRootCwd, "bun run dev");
    expect(await readConfigFile(arrayRootCwd)).toEqual({ dev_command: "bun run dev" });

    const arrayNestedCwd = await tempCwd();
    await writeFile(join(arrayNestedCwd, DEV_SERVER_CONFIG_FILE), JSON.stringify({ app: [] }), "utf-8");
    await updateAgentDevServerDevCommand(arrayNestedCwd, "bun run dev");
    expect(await readConfigFile(arrayNestedCwd)).toEqual({ app: { dev_command: "bun run dev" } });
    expect((await loadAgentDevServerConfig(arrayNestedCwd, "session-e")).devCommand).toBe("bun run dev");
  });

  test("rejects invalid commands and leaves the file untouched", async () => {
    const cwd = await tempCwd();
    const original = JSON.stringify({ dev_command: "bun run dev" });
    await writeFile(join(cwd, DEV_SERVER_CONFIG_FILE), original, "utf-8");

    await expect(updateAgentDevServerDevCommand(cwd, "bun run dev\nrm -rf .")).rejects.toThrow(/single-line/);
    await expect(updateAgentDevServerDevCommand(cwd, "")).rejects.toThrow(/non-empty/);
    await expect(updateAgentDevServerDevCommand(cwd, "x".repeat(501))).rejects.toThrow(/<= 500/);
    await expect(updateAgentDevServerDevCommand(cwd, "docker compose down -v")).rejects.toThrow(
      /must not use docker compose down/,
    );
    await expect(updateAgentDevServerDevCommand(cwd, 42 as never)).rejects.toThrow(/must be a string/);

    expect(await readFile(join(cwd, DEV_SERVER_CONFIG_FILE), "utf-8")).toBe(original);
  });
});

describe("updateAgentDevServerConfig", () => {
  async function tempCwd(): Promise<string> {
    return mkdtemp(join(tmpdir(), "devserver-config-patch-"));
  }

  async function readConfigFile(cwd: string): Promise<unknown> {
    return JSON.parse(await readFile(join(cwd, DEV_SERVER_CONFIG_FILE), "utf-8"));
  }

  test("persists the install command and round-trips through the loader", async () => {
    const cwd = await tempCwd();
    const config = await updateAgentDevServerConfig(cwd, { installCommand: "npm ci" });
    expect(config.installCommand).toBe("npm ci");
    expect(await readConfigFile(cwd)).toEqual({ ignore: [...DEFAULT_PROJECT_IGNORE], install_command: "npm ci" });
    expect((await loadAgentDevServerConfig(cwd, "session-i")).installCommand).toBe("npm ci");
  });

  test("null install command disables install by writing false", async () => {
    const cwd = await tempCwd();
    await writeFile(join(cwd, DEV_SERVER_CONFIG_FILE), JSON.stringify({ install_command: "bun install" }), "utf-8");
    const config = await updateAgentDevServerConfig(cwd, { installCommand: null });
    expect(config.installCommand).toBeNull();
    expect(await readConfigFile(cwd)).toEqual({ install_command: false });
    expect((await loadAgentDevServerConfig(cwd, "session-i")).installCommand).toBeNull();
  });

  test("deletes the camelCase installCommand alias so the edit wins", async () => {
    const cwd = await tempCwd();
    await writeFile(
      join(cwd, DEV_SERVER_CONFIG_FILE),
      JSON.stringify({ app: { installCommand: "composer install", dev_command: "php artisan serve" } }),
      "utf-8",
    );
    await updateAgentDevServerConfig(cwd, { installCommand: "npm ci" });
    expect(await readConfigFile(cwd)).toEqual({ app: { install_command: "npm ci", dev_command: "php artisan serve" } });
    expect((await loadAgentDevServerConfig(cwd, "session-i")).installCommand).toBe("npm ci");
  });

  test("editing only the dev command of a static site keeps its install off and a preview-path edit keeps its server", async () => {
    const cwd = await tempCwd();
    await writeFile(join(cwd, "index.html"), "<h1>hi</h1>", "utf-8");
    const config = await updateAgentDevServerConfig(cwd, { devCommand: "bunx serve -l $PORT" });
    expect(config).toMatchObject({ devCommand: "bunx serve -l $PORT", installCommand: null });
    expect((await loadAgentDevServerConfig(cwd, "session-i")).installCommand).toBeNull();

    const pathOnly = await tempCwd();
    await writeFile(join(pathOnly, "index.html"), "<h1>hi</h1>", "utf-8");
    await updateAgentDevServerPreviewPath(pathOnly, "/app");
    expect(await loadAgentDevServerConfig(pathOnly, "session-i")).toMatchObject({
      devCommand: STATIC_SITE_DEV_COMMAND,
      installCommand: null,
      previewPath: "/app",
    });
  });

  test("updates dev and install commands together while preserving siblings", async () => {
    const cwd = await tempCwd();
    await writeFile(join(cwd, DEV_SERVER_CONFIG_FILE), JSON.stringify({ port: 5055, health_path: "/up" }), "utf-8");
    const config = await updateAgentDevServerConfig(cwd, {
      devCommand: "bun run api -- --port $PORT",
      installCommand: "bun install --frozen-lockfile",
    });
    expect(config.devCommand).toBe("bun run api -- --port $PORT");
    expect(config.installCommand).toBe("bun install --frozen-lockfile");
    expect(await readConfigFile(cwd)).toEqual({
      port: 5055,
      health_path: "/up",
      dev_command: "bun run api -- --port $PORT",
      install_command: "bun install --frozen-lockfile",
    });
  });

  test("rejects a sibling session's config mutation while the cwd is owned, but permits the owner", async () => {
    const cwd = await tempCwd();
    await writeFile(
      join(cwd, DEV_SERVER_CONFIG_FILE),
      JSON.stringify({ install_command: false, dev_command: "bun server.ts", port: 51241 }),
      "utf-8",
    );
    const ownerSessionId = "84111111-2222-3333-4444-555555555555";
    await defaultAgentDevServerCwdOwnership.acquire(cwd, ownerSessionId);
    try {
      await expect(
        updateAgentDevServerConfig(
          join(cwd, "."),
          { devCommand: "bun sibling.ts" },
          { sessionId: "84222222-2222-3333-4444-555555555555" },
        ),
      ).rejects.toMatchObject({ code: AGENT_DEV_SERVER_CWD_BUSY_CODE });
      expect(await readConfigFile(cwd)).toEqual({ install_command: false, dev_command: "bun server.ts", port: 51241 });

      await updateAgentDevServerConfig(cwd, { devCommand: "bun owner.ts" }, { sessionId: ownerSessionId });
      expect(await readConfigFile(cwd)).toEqual({ install_command: false, dev_command: "bun owner.ts", port: 51241 });
    } finally {
      defaultAgentDevServerCwdOwnership.release(cwd, ownerSessionId);
    }
  });

  test("holds cwd ownership for the full config write so a sibling start cannot race it", async () => {
    const cwd = await tempCwd();
    await writeFile(
      join(cwd, DEV_SERVER_CONFIG_FILE),
      JSON.stringify({ install_command: false, dev_command: "sleep 20", port: 51244 }),
      "utf-8",
    );
    const manager = new AgentDevServerManager();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const mutationSessionId = "84333333-2222-3333-4444-555555555555";
    const startSessionId = "84444444-2222-3333-4444-555555555555";

    try {
      const mutation = updateAgentDevServerConfig(cwd, { devCommand: "sleep 21" }, { sessionId: mutationSessionId });
      await expect(manager.start({ sessionId: startSessionId, cwdPath: cwd })).rejects.toMatchObject({
        code: AGENT_DEV_SERVER_CWD_BUSY_CODE,
      });
      await mutation;

      await expect(manager.start({ sessionId: startSessionId, cwdPath: cwd })).resolves.toMatchObject({
        command: "sleep 21",
        state: "running",
      });
    } finally {
      await manager.stop(startSessionId, cwd);
      await manager.stopAll();
      fetchSpy.mockRestore();
    }
  });

  test("same-session start waits for its config mutation queue and observes the completed write", async () => {
    const cwd = await tempCwd();
    await writeFile(
      join(cwd, DEV_SERVER_CONFIG_FILE),
      JSON.stringify({ install_command: false, dev_command: "sleep 20", port: 51247 }),
      "utf-8",
    );
    const cwdOwnership = new AgentDevServerCwdOwnership();
    const manager = new AgentDevServerManager(cwdOwnership);
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const firstMutationStarted = Promise.withResolvers<void>();
    const firstMutationRelease = Promise.withResolvers<void>();
    const secondMutationStarted = Promise.withResolvers<void>();
    const secondMutationRelease = Promise.withResolvers<void>();
    const ownerSessionId = "84500000-2222-3333-4444-555555555555";
    const siblingSessionId = "84511111-2222-3333-4444-555555555555";
    const firstMutation = cwdOwnership.withMutation(cwd, ownerSessionId, async (normalizedCwdPath) => {
      firstMutationStarted.resolve();
      await firstMutationRelease.promise;
      await writeFile(
        join(normalizedCwdPath, DEV_SERVER_CONFIG_FILE),
        JSON.stringify({ install_command: false, dev_command: "sleep 21", port: 51247 }),
        "utf-8",
      );
    });
    const secondMutation = cwdOwnership.withMutation(cwd, ownerSessionId, async (normalizedCwdPath) => {
      secondMutationStarted.resolve();
      await secondMutationRelease.promise;
      await writeFile(
        join(normalizedCwdPath, DEV_SERVER_CONFIG_FILE),
        JSON.stringify({ install_command: false, dev_command: "sleep 22", port: 51247 }),
        "utf-8",
      );
    });
    let starting: Promise<unknown> | null = null;

    try {
      await firstMutationStarted.promise;
      starting = manager.start({ sessionId: ownerSessionId, cwdPath: cwd });
      let startSettled = false;
      void starting.then(
        () => {
          startSettled = true;
        },
        () => {
          startSettled = true;
        },
      );
      await Bun.sleep(100);
      expect(startSettled).toBe(false);
      await expect(manager.start({ sessionId: siblingSessionId, cwdPath: cwd })).rejects.toMatchObject({
        code: AGENT_DEV_SERVER_CWD_BUSY_CODE,
      });

      firstMutationRelease.resolve();
      await secondMutationStarted.promise;
      await Bun.sleep(100);
      expect(startSettled).toBe(false);
      await expect(manager.start({ sessionId: siblingSessionId, cwdPath: cwd })).rejects.toMatchObject({
        code: AGENT_DEV_SERVER_CWD_BUSY_CODE,
      });

      secondMutationRelease.resolve();
      await Promise.all([firstMutation, secondMutation]);
      await expect(starting).resolves.toMatchObject({ command: "sleep 22", state: "running" });
    } finally {
      firstMutationRelease.resolve();
      secondMutationRelease.resolve();
      await Promise.all([firstMutation.catch(() => {}), secondMutation.catch(() => {})]);
      await starting?.catch(() => {});
      await manager.stop(ownerSessionId, cwd);
      await manager.stop(siblingSessionId, cwd);
      await manager.stopAll();
      fetchSpy.mockRestore();
    }
  });

  test("serializes same-owner config mutations so concurrent command and preview edits both survive", async () => {
    const cwd = await tempCwd();
    await writeFile(
      join(cwd, DEV_SERVER_CONFIG_FILE),
      JSON.stringify({ install_command: false, dev_command: "sleep 20", preview_path: "/", port: 51245 }),
      "utf-8",
    );
    const ownerSessionId = "84555555-2222-3333-4444-555555555555";
    await defaultAgentDevServerCwdOwnership.acquire(cwd, ownerSessionId);
    try {
      await Promise.all([
        updateAgentDevServerConfig(cwd, { devCommand: "sleep 21" }, { sessionId: ownerSessionId }),
        updateAgentDevServerPreviewPath(cwd, "/queued", { sessionId: ownerSessionId }),
      ]);
      expect(await readConfigFile(cwd)).toEqual({
        install_command: false,
        dev_command: "sleep 21",
        preview_path: "/queued",
        port: 51245,
      });
    } finally {
      defaultAgentDevServerCwdOwnership.release(cwd, ownerSessionId);
    }
  });

  test("continues a same-owner mutation queue after failure without opening a sibling start window", async () => {
    const cwd = await tempCwd();
    await writeFile(
      join(cwd, DEV_SERVER_CONFIG_FILE),
      JSON.stringify({ install_command: false, dev_command: "sleep 20", preview_path: "/", port: 51246 }),
      "utf-8",
    );
    const manager = new AgentDevServerManager();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const mutationSessionId = "84666666-2222-3333-4444-555555555555";
    const startSessionId = "84777777-2222-3333-4444-555555555555";

    try {
      const mutations = Promise.allSettled([
        updateAgentDevServerConfig(cwd, { devCommand: "echo first\nsecond" }, { sessionId: mutationSessionId }),
        updateAgentDevServerPreviewPath(cwd, "/after-failure", { sessionId: mutationSessionId }),
      ]);
      await expect(manager.start({ sessionId: startSessionId, cwdPath: cwd })).rejects.toMatchObject({
        code: AGENT_DEV_SERVER_CWD_BUSY_CODE,
      });
      const [failed, continued] = await mutations;
      expect(failed.status).toBe("rejected");
      expect(continued.status).toBe("fulfilled");
      expect(await readConfigFile(cwd)).toEqual({
        install_command: false,
        dev_command: "sleep 20",
        preview_path: "/after-failure",
        port: 51246,
      });

      await expect(manager.start({ sessionId: startSessionId, cwdPath: cwd })).resolves.toMatchObject({
        command: "sleep 20",
        state: "running",
      });
    } finally {
      await manager.stop(startSessionId, cwd);
      await manager.stopAll();
      fetchSpy.mockRestore();
    }
  });

  test("rejects an empty patch without writing the file", async () => {
    const cwd = await tempCwd();
    await expect(updateAgentDevServerConfig(cwd, {})).rejects.toThrow(/nothing to update/);
    expect(existsSync(join(cwd, DEV_SERVER_CONFIG_FILE))).toBe(false);
  });

  test("rejects invalid install commands and leaves the file untouched", async () => {
    const cwd = await tempCwd();
    const original = JSON.stringify({ install_command: "bun install" });
    await writeFile(join(cwd, DEV_SERVER_CONFIG_FILE), original, "utf-8");

    await expect(updateAgentDevServerConfig(cwd, { installCommand: "a\nb" })).rejects.toThrow(/single-line/);
    await expect(updateAgentDevServerConfig(cwd, { installCommand: "x".repeat(501) })).rejects.toThrow(/<= 500/);
    await expect(updateAgentDevServerConfig(cwd, { installCommand: 42 as never })).rejects.toThrow(/must be a string/);

    expect(await readFile(join(cwd, DEV_SERVER_CONFIG_FILE), "utf-8")).toBe(original);
  });

  test.each([
    "[]",
    "{not json",
  ])("preview-path updates preserve an invalid existing runtime config: %s", async (original) => {
    const cwd = await tempCwd();
    await writeFile(join(cwd, DEV_SERVER_CONFIG_FILE), original, "utf-8");

    await expect(updateAgentDevServerPreviewPath(cwd, "/preview")).resolves.toEqual(
      expect.objectContaining({ previewPath: "/" }),
    );
    expect(await readFile(join(cwd, DEV_SERVER_CONFIG_FILE), "utf-8")).toBe(original);
  });
});
