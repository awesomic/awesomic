import { afterEach, describe, expect, test } from "bun:test";
import { createECDH } from "node:crypto";
import {
  appendFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ConfigureWebPushInput, configureWebPushEnv, runConfigureWebPushCli } from "./configure-web-push-env.ts";

const tempRoots: string[] = [];

function fixture(contents = "OTHER_SETTING=kept\n"): ConfigureWebPushInput {
  const repoRoot = realpathSync(mkdtempSync(join(tmpdir(), "web-push-env-")));
  tempRoots.push(repoRoot);
  mkdirSync(join(repoRoot, "worker-engine"));
  writeFileSync(join(repoRoot, "worker-engine", ".env"), contents, { mode: 0o644 });
  return {
    repoRoot,
    cwd: repoRoot,
    environment: "local",
    envFile: "worker-engine/.env",
    publicAppUrl: "https://studio.example.test",
    rotate: false,
    backupFile: null,
  };
}

function values(path: string): Map<string, string> {
  return new Map(
    readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => /^[A-Z0-9_]+=/.test(line))
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
}

function envPath(input: ConfigureWebPushInput): string {
  return join(input.repoRoot, "worker-engine", ".env");
}

function cliArgs(input: ConfigureWebPushInput): string[] {
  return ["--environment", input.environment, "--env-file", input.envFile, "--public-app-url", input.publicAppUrl];
}

async function runCli(input: ConfigureWebPushInput, extra: string[] = []) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runConfigureWebPushCli([...cliArgs(input), ...extra], {
    repoRoot: input.repoRoot,
    cwd: input.cwd,
    stdout: (message) => stdout.push(message),
    stderr: (message) => stderr.push(message),
  });
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("configureWebPushEnv", () => {
  test("generates a matching pair, enables push, and preserves unrelated env", async () => {
    const input = fixture();
    const result = await configureWebPushEnv(input);

    expect(result).toEqual({ action: "generated", environment: "local" });
    const env = values(envPath(input));
    expect(env.get("OTHER_SETTING")).toBe("kept");
    expect(env.get("PUSH_NOTIFICATIONS_ENABLED")).toBe("true");
    expect(env.get("PUBLIC_APP_URL")).toBe("https://studio.example.test");
    expect(env.get("PUSH_MAX_PER_USER_PER_HOUR")).toBe("10");
    const publicKey = Buffer.from(env.get("VAPID_PUBLIC_KEY") ?? "", "base64url");
    const privateKey = Buffer.from(env.get("VAPID_PRIVATE_KEY") ?? "", "base64url");
    expect(publicKey).toHaveLength(65);
    expect(publicKey[0]).toBe(0x04);
    expect(privateKey).toHaveLength(32);
    const derived = createECDH("prime256v1");
    derived.setPrivateKey(privateKey);
    expect(derived.getPublicKey(undefined, "uncompressed")).toEqual(publicKey);
    expect(lstatSync(envPath(input)).mode & 0o777).toBe(0o600);
  });

  test("preserves an existing valid pair and equal canonical origin", async () => {
    const input = fixture("PUBLIC_APP_URL=https://studio.example.test/\n");
    await configureWebPushEnv(input);
    const before = values(envPath(input));

    const result = await configureWebPushEnv(input);

    expect(result.action).toBe("preserved");
    const after = values(envPath(input));
    expect(after.get("VAPID_PUBLIC_KEY")).toBe(before.get("VAPID_PUBLIC_KEY"));
    expect(after.get("VAPID_PRIVATE_KEY")).toBe(before.get("VAPID_PRIVATE_KEY"));
  });

  test("CLI generate, preserve, rotate, and error output never contains either key", async () => {
    const input = fixture();
    const generated = await runCli(input);
    expect(generated).toMatchObject({ code: 0, stderr: "" });
    const firstPair = values(envPath(input));
    for (const secret of [firstPair.get("VAPID_PUBLIC_KEY"), firstPair.get("VAPID_PRIVATE_KEY")]) {
      expect(`${generated.stdout}\n${generated.stderr}`).not.toContain(secret ?? "missing-key");
    }

    const preserved = await runCli(input);
    expect(preserved).toMatchObject({ code: 0, stderr: "" });
    for (const secret of [firstPair.get("VAPID_PUBLIC_KEY"), firstPair.get("VAPID_PRIVATE_KEY")]) {
      expect(`${preserved.stdout}\n${preserved.stderr}`).not.toContain(secret ?? "missing-key");
    }

    const backupRoot = realpathSync(mkdtempSync(join(tmpdir(), "web-push-cli-backup-")));
    tempRoots.push(backupRoot);
    const rotated = await runCli(input, ["--rotate", "--backup-file", join(backupRoot, "vapid.env")]);
    expect(rotated).toMatchObject({ code: 0, stderr: "" });
    const secondPair = values(envPath(input));
    for (const secret of [
      firstPair.get("VAPID_PUBLIC_KEY"),
      firstPair.get("VAPID_PRIVATE_KEY"),
      secondPair.get("VAPID_PUBLIC_KEY"),
      secondPair.get("VAPID_PRIVATE_KEY"),
    ]) {
      expect(`${rotated.stdout}\n${rotated.stderr}`).not.toContain(secret ?? "missing-key");
    }

    const failed = await runCli({ ...input, publicAppUrl: "https://other.example.com" });
    expect(failed.code).toBe(2);
    for (const secret of [secondPair.get("VAPID_PUBLIC_KEY"), secondPair.get("VAPID_PRIVATE_KEY")]) {
      expect(`${failed.stdout}\n${failed.stderr}`).not.toContain(secret ?? "missing-key");
    }

    const argvSentinel = "SYNTHETIC_PRIVATE_KEY_SHOULD_NOT_ECHO";
    const argvStdout: string[] = [];
    const argvStderr: string[] = [];
    const argvCode = await runConfigureWebPushCli([argvSentinel], {
      repoRoot: input.repoRoot,
      cwd: input.cwd,
      stdout: (message) => argvStdout.push(message),
      stderr: (message) => argvStderr.push(message),
    });
    expect(argvCode).toBe(2);
    expect(`${argvStdout.join("\n")}\n${argvStderr.join("\n")}`).not.toContain(argvSentinel);
  });

  test("refuses to overwrite a differing shared application origin without echoing it", async () => {
    const input = fixture("PUBLIC_APP_URL=https://other.example.com\n");
    await expect(configureWebPushEnv(input)).rejects.toThrow("existing PUBLIC_APP_URL differs");
    try {
      await configureWebPushEnv(input);
    } catch (error) {
      expect(String(error)).not.toContain("other.example.com");
      expect(String(error)).not.toContain("studio.example.test");
    }
  });

  test("backs up a valid existing pair outside the checkout before rotation", async () => {
    const input = fixture();
    await configureWebPushEnv(input);
    const before = values(envPath(input));
    const backupRoot = realpathSync(mkdtempSync(join(tmpdir(), "web-push-backup-")));
    tempRoots.push(backupRoot);
    const backupFile = join(backupRoot, "development-vapid.env");

    const result = await configureWebPushEnv({
      ...input,
      environment: "development",
      rotate: true,
      backupFile,
    });

    expect(result.action).toBe("rotated");
    expect(values(envPath(input)).get("VAPID_PUBLIC_KEY")).not.toBe(before.get("VAPID_PUBLIC_KEY"));
    const backup = values(backupFile);
    expect(backup.get("VAPID_PUBLIC_KEY")).toBe(before.get("VAPID_PUBLIC_KEY"));
    expect(backup.get("VAPID_PRIVATE_KEY")).toBe(before.get("VAPID_PRIVATE_KEY"));
    expect(lstatSync(backupFile).mode & 0o777).toBe(0o600);
  });

  test("refuses unsafe rotation backup targets", async () => {
    const input = fixture();
    await configureWebPushEnv(input);
    await expect(configureWebPushEnv({ ...input, rotate: true })).rejects.toThrow("--backup-file is required");
    await expect(
      configureWebPushEnv({ ...input, rotate: true, backupFile: join(input.repoRoot, "backup.env") }),
    ).rejects.toThrow("outside the checkout");

    const backupRoot = realpathSync(mkdtempSync(join(tmpdir(), "web-push-existing-backup-")));
    tempRoots.push(backupRoot);
    const existingBackup = join(backupRoot, "existing.env");
    writeFileSync(existingBackup, "DO_NOT_REPLACE=yes\n", { mode: 0o600 });
    await expect(configureWebPushEnv({ ...input, rotate: true, backupFile: existingBackup })).rejects.toThrow();
    expect(readFileSync(existingBackup, "utf8")).toBe("DO_NOT_REPLACE=yes\n");
  });

  test("rejects a missing env, non-root cwd, alternate target, symlink, and hardlink", async () => {
    const missing = fixture();
    rmSync(envPath(missing));
    await expect(configureWebPushEnv(missing)).rejects.toThrow("worker-engine/.env is missing");

    const wrongCwd = fixture();
    await expect(configureWebPushEnv({ ...wrongCwd, cwd: dirname(wrongCwd.repoRoot) })).rejects.toThrow(
      "exact checkout root",
    );
    await expect(configureWebPushEnv({ ...wrongCwd, envFile: "/tmp/.env" })).rejects.toThrow(
      "checkout's exact worker-engine/.env",
    );

    const symlinked = fixture();
    const realEnv = join(symlinked.repoRoot, "real.env");
    writeFileSync(realEnv, "OTHER_SETTING=kept\n");
    rmSync(envPath(symlinked));
    symlinkSync(realEnv, envPath(symlinked));
    await expect(configureWebPushEnv(symlinked)).rejects.toThrow();

    const hardlinked = fixture();
    linkSync(envPath(hardlinked), join(hardlinked.repoRoot, "second-link"));
    await expect(configureWebPushEnv(hardlinked)).rejects.toThrow("non-hard-linked");
  });

  test("rejects invalid cap and incomplete or mismatched pairs without echoing key material", async () => {
    const invalidCap = fixture("PUSH_MAX_PER_USER_PER_HOUR=zero\n");
    await expect(configureWebPushEnv(invalidCap)).rejects.toThrow("strict positive integer");

    const incomplete = fixture("VAPID_PRIVATE_KEY=private-value-must-not-echo\n");
    try {
      await configureWebPushEnv(incomplete);
      throw new Error("expected incomplete pair rejection");
    } catch (error) {
      expect(String(error)).toContain("incomplete");
      expect(String(error)).not.toContain("private-value-must-not-echo");
    }

    const first = fixture();
    await configureWebPushEnv(first);
    const firstValues = values(envPath(first));
    const second = fixture();
    await configureWebPushEnv(second);
    const secondValues = values(envPath(second));
    const mismatched = fixture(
      `VAPID_PUBLIC_KEY=${firstValues.get("VAPID_PUBLIC_KEY")}\nVAPID_PRIVATE_KEY=${secondValues.get("VAPID_PRIVATE_KEY")}\n`,
    );
    try {
      await configureWebPushEnv(mismatched);
      throw new Error("expected mismatched pair rejection");
    } catch (error) {
      expect(String(error)).toContain("does not match");
      expect(String(error)).not.toContain(firstValues.get("VAPID_PUBLIC_KEY") ?? "never");
      expect(String(error)).not.toContain(secondValues.get("VAPID_PRIVATE_KEY") ?? "never");
    }
  });

  test("validates the exported boundary and serializes utility writers", async () => {
    const input = fixture();
    await expect(configureWebPushEnv({ ...input, publicAppUrl: "value\nINJECTED=yes" })).rejects.toThrow(
      "valid absolute HTTP(S) origin",
    );
    await expect(
      configureWebPushEnv({ ...input, environment: "production" as ConfigureWebPushInput["environment"] }),
    ).rejects.toThrow("local or development");
    await expect(configureWebPushEnv({ ...input, backupFile: "/tmp/unexpected-backup" })).rejects.toThrow(
      "only with explicit rotation",
    );

    mkdirSync(`${envPath(input)}.web-push-setup-lock`, { mode: 0o700 });
    await expect(configureWebPushEnv(input)).rejects.toThrow("already active");
  });

  test("removes a populated secret temp after detecting a concurrent env update", async () => {
    const original = `OTHER_SETTING=${"x".repeat(16 * 1024 * 1024)}\n`;
    const input = fixture(original);
    const pending = configureWebPushEnv(input);
    let observedTemporary = false;
    for (let attempt = 0; attempt < 10_000; attempt += 1) {
      if (readdirSync(join(input.repoRoot, "worker-engine")).some((name) => name.startsWith(".env.tmp-"))) {
        appendFileSync(envPath(input), "CONCURRENT_UPDATE=preserve\n");
        observedTemporary = true;
        break;
      }
      await Bun.sleep(0);
    }
    expect(observedTemporary).toBe(true);
    await expect(pending).rejects.toThrow("changed during setup");
    expect(readFileSync(envPath(input), "utf8")).toEndWith("CONCURRENT_UPDATE=preserve\n");
    expect(readdirSync(join(input.repoRoot, "worker-engine")).filter((name) => name.startsWith(".env.tmp-"))).toEqual(
      [],
    );
    expect(readdirSync(join(input.repoRoot, "worker-engine"))).not.toContain(".env.web-push-setup-lock");
  });
});
