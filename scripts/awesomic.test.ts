// `./awesomic setup` against fake `docker` and friends on PATH (scripts/awesomic-test-kit.ts): the
// .env it writes, the release it installs, the update trigger, the commands it runs and what it
// prints. The live run against real Docker is the self-host verification lane's.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RELEASE_IMAGES } from "../worker-engine/src/shared/release-feed.ts";
import { createFakeInstall, type FakeInstall, repo } from "./awesomic-test-kit.ts";

const CODE = "ABCD-EFGH-JKMN";
const RELEASE = "2026.10.18-1";

let install: FakeInstall;
let dir: string;

beforeEach(() => {
  install = createFakeInstall();
  dir = install.dir;
  install.publish(RELEASE);
});

afterEach(() => install.cleanup());

const run = (args: string[], env: Record<string, string> = {}, stdin?: string) => install.run(args, env, stdin);
const envText = () => readFileSync(join(dir, "worker-engine/.env"), "utf8");
const lastValue = (key: string) =>
  envText()
    .split("\n")
    .findLast((line) => line.startsWith(`${key}=`))
    ?.slice(key.length + 1) ?? "";
const dockerLog = () => install.fakeLog("docker.log");

describe("./awesomic setup", () => {
  test("fills the generate-once block once, private to the owner, and prints the setup link", () => {
    const first = run(["setup", "--no-open"], { FAKE_CODE: `${CODE}\n` });
    expect(first.code).toBe(0);
    expect(first.out).toContain(`AWESOMIC_SETUP_URL=http://localhost/install#code=${CODE}\n`);
    const postgres = lastValue("POSTGRES_PASSWORD");
    const redis = lastValue("REDIS_PASSWORD");
    for (const key of ["POSTGRES_PASSWORD", "REDIS_PASSWORD", "SOMIC_SECRET_ENC_KEY", "FIGMA_PAT_ENC_KEY"]) {
      expect(lastValue(key)).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(postgres).not.toBe(redis);
    expect(lastValue("DATABASE_URL")).toBe(`postgresql://worker:${postgres}@postgres:5432/worker_engine`);
    expect(lastValue("REDIS_URL")).toBe(`redis://:${redis}@redis:6379`);
    expect(statSync(join(dir, "worker-engine/.env")).mode & 0o777).toBe(0o600);
    expect(first.out).not.toContain(postgres);
    expect(dockerLog()).toContain(`compose -f ${dir}/docker-compose.selfhost.yml up -d\n`);
    expect(dockerLog()).not.toContain("--build");
    expect(readFileSync(join(dir, ".env"), "utf8")).toContain(`AWESOMIC_VERSION=${RELEASE}\n`);

    const before = envText();
    expect(run(["setup", "--no-open"], { FAKE_CODE: CODE }).code).toBe(0);
    expect(envText()).toBe(before);
  });

  test("keeps a value the owner already set", () => {
    const example = readFileSync(join(dir, "worker-engine/.env.example"), "utf8");
    writeFileSync(join(dir, "worker-engine/.env"), example.replace(/^REDIS_PASSWORD=$/m, "REDIS_PASSWORD=mine"));
    expect(run(["setup", "--no-open"], { FAKE_CODE: CODE }).code).toBe(0);
    expect(lastValue("REDIS_PASSWORD")).toBe("mine");
    expect(lastValue("REDIS_URL")).toBe("redis://:mine@redis:6379");
  });

  test("uses PUBLIC_APP_URL for the link and exits 3 once installed", () => {
    run(["setup", "--no-open"], { FAKE_CODE: CODE });
    writeFileSync(join(dir, "worker-engine/.env"), `${envText()}PUBLIC_APP_URL=https://studio.example.com/\n`);
    expect(run(["setup", "--no-open"], { FAKE_CODE: CODE }).out).toContain(
      `AWESOMIC_SETUP_URL=https://studio.example.com/install#code=${CODE}`,
    );
    const installed = run(["setup", "--no-open"], { FAKE_CODE: "" });
    expect(installed.code).toBe(3);
    expect(installed.out).toContain(
      "already installed: sign in at https://studio.example.com/login, or run ./awesomic open",
    );
  });

  test("creates the owner from the shell with the password on stdin, and passes exit 3 through", () => {
    const args = ["setup", "--owner-email", "owner@example.test", "--owner-name", "Owner", "--owner-password-stdin"];
    const created = run(args, {}, "s3cret-pass\n");
    expect(created.code).toBe(0);
    expect(dockerLog()).toContain(
      "exec -T worker bun run scripts/create-admin.ts --email owner@example.test --name Owner",
    );
    expect(dockerLog()).not.toContain("s3cret-pass");
    expect(install.fakeLog("stdin")).toBe("s3cret-pass\n");
    expect(created.out).not.toContain("AWESOMIC_SETUP_URL");

    expect(run(args, { FAKE_CREATE_EXIT: "3" }, "s3cret-pass\n").code).toBe(3);
  });

  test("still accepts the older --admin-* spellings of the owner flags", () => {
    const args = ["setup", "--admin-email", "owner@example.test", "--admin-name", "Owner", "--admin-password-stdin"];
    expect(run(args, {}, "s3cret-pass\n").code).toBe(0);
    expect(dockerLog()).toContain(
      "exec -T worker bun run scripts/create-admin.ts --email owner@example.test --name Owner",
    );
  });

  test("refuses partial owner flags and a missing Compose v2 before touching anything", () => {
    const partial = run(["setup", "--owner-email", "owner@example.test"]);
    expect(partial.code).toBe(2);
    expect(partial.err).toContain("--owner-email, --owner-name and --owner-password-stdin go together");

    const noCompose = run(["setup"], { FAKE_VERSION_EXIT: "1" });
    expect(noCompose.code).toBe(1);
    expect(noCompose.err).toContain("Docker with Compose v2 is required");
    expect(() => statSync(join(dir, "worker-engine/.env"))).toThrow();
  });

  test("reads the code file B1 writes, at the image's working directory", () => {
    const script = readFileSync(join(repo, "awesomic"), "utf8");
    const setupCode = readFileSync(join(repo, "worker-engine/src/auth/setup-code.ts"), "utf8");
    const dockerfile = readFileSync(join(repo, "worker-engine/Dockerfile"), "utf8");
    expect(setupCode).toContain("SETUP_CODE_RELATIVE_PATH = `${ARTIFACT_PATHS.ROOT_DIR}/install/setup-code`");
    expect(dockerfile).toContain("WORKDIR /app/worker-engine");
    expect(script).toContain('SETUP_CODE_PATH="/app/worker-engine/artifacts/install/setup-code"');
  });
});

describe("./awesomic open", () => {
  const SIGNIN = "PQRS-TVWX-YZ01";

  test("opens the setup link while Awesomic is not claimed yet, and never asks for a sign-in code", () => {
    run(["setup", "--no-open"], { FAKE_CODE: CODE });
    const opened = run(["open", "--no-open"], { FAKE_CODE: CODE, FAKE_SIGNIN_CODE: SIGNIN });
    expect(opened.code).toBe(0);
    expect(opened.out).toContain(`AWESOMIC_SETUP_URL=http://localhost/install#code=${CODE}\n`);
    expect(dockerLog()).not.toContain("--signin-code");
  });

  test("once claimed, prints a one-time sign-in link from the worker's code, at PUBLIC_APP_URL", () => {
    run(["setup", "--no-open"], { FAKE_CODE: CODE });
    writeFileSync(join(dir, "worker-engine/.env"), `${envText()}PUBLIC_APP_URL=https://studio.example.com/\n`);
    const opened = run(["open", "--no-open"], { FAKE_CODE: "", FAKE_SIGNIN_CODE: SIGNIN });
    expect(opened.code).toBe(0);
    expect(opened.out).toContain(`AWESOMIC_SIGNIN_URL=https://studio.example.com/install#signin=${SIGNIN}\n`);
    expect(opened.out).toContain("works once, for 10 minutes");
    expect(dockerLog()).toContain("exec -T worker bun run scripts/create-admin.ts --signin-code\n");
  });

  test("passes the worker's refusal through and fails when no code comes back", () => {
    run(["setup", "--no-open"], { FAKE_CODE: CODE });
    const refused = run(["open", "--no-open"], { FAKE_CODE: "", FAKE_CREATE_EXIT: "1" });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("No owner account yet");
    expect(refused.out).not.toContain("AWESOMIC_SIGNIN_URL");
  });

  test("refuses before setup has run", () => {
    const early = run(["open"]);
    expect(early.code).toBe(1);
    expect(early.err).toContain("run ./awesomic setup");
  });
});

describe("./awesomic setup needs a running Docker and a finished install step", () => {
  test("Docker installed but not running: exits 1 with what to do, before writing or starting anything", () => {
    install.touch("docker-down");
    const result = run(["setup", "--no-open"], { FAKE_CODE: CODE });
    expect(result.code).toBe(1);
    expect(result.err).toContain("Docker is not running, or this user cannot reach it");
    expect(install.has("worker-engine/.env")).toBe(false);
    expect(install.has("logs/update.log")).toBe(false);
    expect(dockerLog()).not.toContain(" up -d");
  });

  test("an update that skips (another update holds the lock) stops setup: nothing is started", () => {
    const lockDir = join(dir, "update/.lock");
    Bun.spawnSync(["mkdir", "-p", lockDir]);
    writeFileSync(join(lockDir, "pid"), `${process.pid}\n`);
    const result = run(["setup", "--no-open"], { FAKE_CODE: CODE });
    expect(result.code).toBe(1);
    expect(result.err).toContain("the install was skipped, so there is nothing to start");
    expect(dockerLog()).not.toContain(" up -d");
  });

  test("an installed release whose feed is unreachable later is not swapped for a source build", () => {
    expect(run(["setup", "--no-open"], { FAKE_CODE: CODE }).code).toBe(0);
    Bun.spawnSync(["rm", "-rf", join(install.fake, "feed")]);
    const result = run(["setup", "--no-open"], { FAKE_CODE: CODE });
    expect(result.code).toBe(1);
    expect(result.err).toContain("the install did not finish");
    expect(dockerLog()).not.toContain("docker-compose.build.yml");
    expect(readFileSync(join(dir, ".env"), "utf8")).toContain(`AWESOMIC_VERSION=${RELEASE}\n`);
  });
});

describe("./awesomic setup builds from this checkout when no signed release can be installed", () => {
  const sourcePins = RELEASE_IMAGES.map(
    (name) => `AWESOMIC_${name.toUpperCase().replaceAll("-", "_")}_IMAGE=awesomic-source/${name}:local`,
  );
  const expectSourceBuild = (result: { code: number; out: string }) => {
    expect(result.code).toBe(0);
    const log = dockerLog();
    const build = log.indexOf(
      `compose -f ${dir}/docker-compose.selfhost.yml -f ${dir}/docker-compose.build.yml build\n`,
    );
    expect(build).toBeGreaterThanOrEqual(0);
    expect(log.indexOf(`compose -f ${dir}/docker-compose.selfhost.yml up -d\n`)).toBeGreaterThan(build);
    const pins = readFileSync(join(dir, ".env"), "utf8");
    for (const pin of sourcePins) expect(pins).toContain(`${pin}\n`);
    expect(pins).not.toContain("AWESOMIC_VERSION=");
    expect(result.out).toContain("Automatic updates are off: this Studio runs images built from this checkout");
    expect(install.fakeLog("crontab")).toBe("");
    expect(install.fakeLog("systemctl.log")).toBe("");
    expect(result.out).toContain(`AWESOMIC_SETUP_URL=http://localhost/install#code=${CODE}\n`);
  };

  test("no release published yet: one logged skip, then the source build, started, with no update trigger", () => {
    const fresh = createFakeInstall();
    install.cleanup();
    install = fresh;
    dir = fresh.dir;
    const result = run(["setup", "--no-open"], { FAKE_CODE: CODE });
    expect(result.out).toContain("skip could not reach the release feed");
    expect(result.out).toContain("No signed release could be installed, so Awesomic is built from this checkout");
    expectSourceBuild(result);
  });

  test("no update/trust: the same source build", () => {
    Bun.spawnSync(["rm", "-f", join(dir, "update/trust")]);
    const result = run(["setup", "--no-open"], { FAKE_CODE: CODE });
    expect(result.out).toContain("update/trust is missing, so there is no release source");
    expectSourceBuild(result);
  });

  test("--build skips the release feed even when a release exists", () => {
    const result = run(["setup", "--no-open", "--build"], { FAKE_CODE: CODE });
    expectSourceBuild(result);
    expect(install.fakeLog("curl.log")).toBe("");
    expect(result.out).not.toContain("Installing the newest signed");
  });

  test("a failed build stops setup before anything starts", () => {
    const result = run(["setup", "--no-open", "--build"], { FAKE_CODE: CODE, FAKE_BUILD_EXIT: "1" });
    expect(result.code).toBe(1);
    expect(result.err).toContain("the build did not finish");
    expect(dockerLog()).not.toContain(" up -d");
    expect(install.has(".env")).toBe(false);
  });

  test("the pins name exactly the tags docker-compose.build.yml builds", () => {
    const overlay = readFileSync(join(repo, "docker-compose.build.yml"), "utf8");
    const tags = [...overlay.matchAll(/^ {4}image: (\S+)$/gm)].map((m) => m[1]);
    expect(tags.sort()).toEqual(RELEASE_IMAGES.map((name) => `awesomic-source/${name}:local`).sort());
  });
});

describe("./awesomic setup installs the always-on update trigger", () => {
  test("systemd: a oneshot service and a 04:00 + jitter, catch-up-after-boot timer that systemd-analyze accepts", () => {
    install.touch("systemd");
    const result = run(["setup", "--no-open"], { FAKE_CODE: CODE });
    expect(result.code).toBe(0);
    const unitDir = join(dir, ".config/systemd/user");
    const service = readFileSync(join(unitDir, "awesomic-update.service"), "utf8");
    const timer = readFileSync(join(unitDir, "awesomic-update.timer"), "utf8");
    expect(service).toContain(`ExecStart=${dir}/awesomic update\n`);
    expect(service).toContain(`WorkingDirectory=${dir}\n`);
    for (const line of ["OnCalendar=*-*-* 04:00:00", "RandomizedDelaySec=3600", "Persistent=true", "OnBootSec=15min"]) {
      expect(timer).toContain(`${line}\n`);
    }
    expect(install.fakeLog("systemctl.log")).toContain("--user enable --now awesomic-update.timer");
    expect(result.out).toContain("Automatic updates: systemd timer");
  });

  test.skipIf(!Bun.which("systemd-analyze"))("systemd-analyze verify: the generated units are valid", () => {
    install.touch("systemd");
    run(["setup", "--no-open"], { FAKE_CODE: CODE });
    const unitDir = join(dir, ".config/systemd/user");
    const verify = Bun.spawnSync([
      "systemd-analyze",
      "verify",
      join(unitDir, "awesomic-update.service"),
      join(unitDir, "awesomic-update.timer"),
    ]);
    expect(verify.stderr.toString()).toBe("");
    expect(verify.exitCode).toBe(0);
  });

  test("cron where there is no systemd: one daily line and one after boot, replaced on a second setup", () => {
    run(["setup", "--no-open"], { FAKE_CODE: CODE });
    run(["setup", "--no-open"], { FAKE_CODE: CODE });
    const lines = install.fakeLog("crontab").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      new RegExp(
        `^\\d{1,2} 4 \\* \\* \\* cd ${dir} && PATH=\\S+ \\./awesomic update >/dev/null 2>&1 # awesomic-update$`,
      ),
    );
    expect(lines[1]).toStartWith("@reboot sleep 900; cd ");
  });

  test("launchd on macOS: daily at 04:MM and at login, with a PATH that finds Docker", () => {
    install.touch("uname", "Darwin\n");
    const result = run(["setup", "--no-open"], { FAKE_CODE: CODE });
    expect(result.code).toBe(0);
    const plist = readFileSync(join(dir, "Library/LaunchAgents/com.awesomic.update.plist"), "utf8");
    expect(plist).toContain(`<string>${dir}/awesomic</string><string>update</string>`);
    expect(plist).toContain("<key>Hour</key><integer>4</integer>");
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(install.fakeLog("launchctl.log")).toContain("load -w");
  });

  test("the install itself goes through the signed update path, so a bad release never starts", () => {
    writeFileSync(join(install.fake, "feed/latest/download/release.json.bundle"), "signed:0000");
    const result = run(["setup", "--no-open"], { FAKE_CODE: CODE });
    expect(result.code).toBe(1);
    expect(result.err).toContain("the install did not finish: see logs/update.log");
    expect(dockerLog()).not.toContain(" up -d");
  });
});
