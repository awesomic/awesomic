// `./awesomic update` against fake docker/cosign/pg_dump/curl (scripts/awesomic-test-kit.ts): a bad
// signature or file changes nothing, an unhealthy release rolls back by itself, a revoked release is
// never installed and a running one is left, a full disk or failed backup stops before any change,
// the worker drains before the swap, Docker down is one logged skip. Live proof: plan S15/S16.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeInstall, type FakeInstall, releaseFile } from "./awesomic-test-kit.ts";

const A = "2026.10.18-1";
const B = "2026.10.19-1";
const C = "2026.10.20-1";

let i: FakeInstall;
beforeEach(() => {
  i = createFakeInstall();
});
afterEach(() => i.cleanup());

const update = () => i.run(["update"]);
const updateLog = () => i.read("logs/update.log");
const docker = () => i.fakeLog("docker.log");
const pin = (key: string) =>
  i
    .read(".env")
    .split("\n")
    .findLast((line) => line.startsWith(`${key}=`))
    ?.slice(key.length + 1);
const backups = () => readdirSync(join(i.dir, "backups")).filter((name) => name.endsWith(".dump"));

/** Installs A then B, the normal way. */
function installAThenB() {
  i.publish(A);
  expect(update().code).toBe(0);
  i.publish(B);
  expect(update().code).toBe(0);
}

/** Nothing on the host moved: files, pins, no drain, no restart (and, unless `pulled`, no pull or backup). */
function expectNoChange(before: Record<string, string>, dockerBefore: string, pulled = false) {
  expect(i.snapshot()).toEqual(before);
  const after = docker().slice(dockerBefore.length);
  for (const step of ["stop worker", " up -d", "image rm"]) expect(after).not.toContain(step);
  if (!pulled) for (const step of ["pull ", "pg_dump"]) expect(after).not.toContain(step);
  expect(i.has("update/state")).toBe(false);
}

describe("./awesomic update installs a signed release", () => {
  test("first install: verify, pull by digest, pin, start, health; no backup or drain", () => {
    const feed = i.publish(A);
    const result = update();
    expect(result.code).toBe(0);
    for (const path of ["docker-compose.selfhost.yml", "Caddyfile.selfhost", "awesomic"]) {
      expect(i.read(path)).toBe(releaseFile(path as never, A));
    }
    expect(statSync(join(i.dir, "awesomic")).mode & 0o111).toBe(0o111);
    expect(pin("AWESOMIC_VERSION")).toBe(A);
    for (const image of feed.images) {
      const key = `AWESOMIC_${image.name.toUpperCase().replace("-", "_")}_IMAGE`;
      expect(pin(key)).toBe(`${image.repository}@${image.digest}`);
      expect(docker()).toContain(`pull -q ${image.repository}@${image.digest}`);
      expect(i.fakeLog("cosign.log")).toContain(`verify --certificate-identity-regexp `);
    }
    expect(i.fakeLog("cosign-images.log")).toMatch(/^ghcr\.io\/sigstore\/cosign\/cosign:v[\d.]+@sha256:[0-9a-f]{64}\n/);
    expect(docker()).not.toContain("pg_dump");
    expect(docker()).not.toContain("stop worker");
    expect(updateLog()).toMatch(/ verify .* done installed 2026\.10\.18-1/s);
    expect(i.has(`update/releases/${A}/files/awesomic`)).toBe(true);
  });

  test("a private umask still lets cosign, which runs as its own user, read the staged release", () => {
    // mktemp makes the staging directory 0700 and a 0077 umask makes every file private; the fake
    // docker refuses /work the way the real cosign image (uid 65532) does when others cannot read it.
    const umask = join(i.fake, "umask-077.sh");
    writeFileSync(umask, "umask 077\n");
    const feed = i.publish(A);
    expect(i.run(["update"], { BASH_ENV: umask }).code).toBe(0);
    expect(pin("AWESOMIC_VERSION")).toBe(A);
    expect(i.fakeLog("cosign.log")).toContain("verify-blob ");
    for (const image of feed.images) expect(docker()).toContain(`pull -q ${image.repository}@${image.digest}`);
  });

  test("the staging directory stays private while worker.log, which can carry the setup code, is written", () => {
    i.publish(A);
    expect(update().code).toBe(0);
    const modes = i.fakeLog("staging-modes").trim().split("\n");
    expect(modes.length).toBeGreaterThan(0);
    for (const mode of modes) expect(mode).toBe("drwx------");
  });

  test("key mode: a private public-key file is still read by cosign under a 0077 umask", () => {
    const umask = join(i.fake, "umask-077.sh");
    writeFileSync(umask, "umask 077\n");
    const trust = i
      .read("update/trust")
      .split("\n")
      .filter((line) => !/^(identity|issuer) /.test(line));
    writeFileSync(join(i.dir, "update/trust"), [...trust, "key trust.pub", ""].join("\n"));
    writeFileSync(join(i.dir, "update/trust.pub"), "-----BEGIN PUBLIC KEY-----\nfake\n-----END PUBLIC KEY-----\n", {
      mode: 0o600,
    });
    i.publish(A);
    expect(i.run(["update"], { BASH_ENV: umask }).code).toBe(0);
    expect(pin("AWESOMIC_VERSION")).toBe(A);
    expect(i.fakeLog("cosign.log")).toMatch(/verify-blob --key \S+\/trust\.key --insecure-ignore-tlog=true/);
  });

  test("N-1 → N: backup, then drain, then swap, then start and health, each step logged", () => {
    i.publish(A);
    update();
    const envBefore = i.read(".env");
    i.publish(B);
    expect(update().code).toBe(0);
    const log = docker();
    const at = (s: string) => log.lastIndexOf(s);
    expect(at("pg_dump")).toBeLessThan(at("stop worker"));
    expect(at("stop worker")).toBeLessThan(at("up -d"));
    // The worker drained while A's files and pins were still in place.
    expect(i.fakeLog("at-stop")).toContain(
      new Bun.CryptoHasher("sha256").update(releaseFile("docker-compose.selfhost.yml", A)).digest("hex"),
    );
    expect(i.fakeLog("at-stop")).toContain(new Bun.CryptoHasher("sha256").update(envBefore).digest("hex"));
    expect(pin("AWESOMIC_VERSION")).toBe(B);
    expect(i.read("awesomic")).toBe(releaseFile("awesomic", B));
    const [dump] = backups();
    expect(dump).toMatch(new RegExp(`^awesomic-\\d{8}T\\d{6}Z-${A.replaceAll(".", "\\.")}\\.dump$`));
    expect(statSync(join(i.dir, "backups", dump)).mode & 0o777).toBe(0o600);
    expect(statSync(join(i.dir, "backups")).mode & 0o777).toBe(0o700);
    for (const step of ["start", "verify", "backup", "drain", "swap", "done"])
      expect(updateLog()).toContain(` ${step} `);
  });

  test("keeps the user's own .env lines (the host ports too) and only replaces its pins", () => {
    writeFileSync(join(i.dir, ".env"), "MY_LINE=1\nAWESOMIC_HTTP_PORT=8080\n");
    i.publish(A);
    update();
    i.publish(B);
    update();
    expect(i.read(".env")).toStartWith("MY_LINE=1\nAWESOMIC_HTTP_PORT=8080\nAWESOMIC_VERSION=2026.10.19-1\n");
    expect(i.read(".env").match(/AWESOMIC_VERSION=/g)).toHaveLength(1);
    expect(i.read(".env").match(/_IMAGE=/g)).toHaveLength(3);
  });

  test("a pin that is not a release version stops it (never treated as a fresh install)", () => {
    writeFileSync(join(i.dir, ".env"), "AWESOMIC_VERSION=junk\n");
    i.publish(A);
    expect(update().code).toBe(1);
    expect(updateLog()).toContain("AWESOMIC_VERSION in .env is not a release version");
    expect(docker()).not.toContain("pull ");
  });

  test("up to date: nothing runs; an older signed feed (replay) never downgrades", () => {
    installAThenB();
    const before = i.snapshot();
    const dockerBefore = docker();
    expect(update().code).toBe(0);
    expect(updateLog()).toContain(`done up to date on ${B}`);
    i.publish(A);
    expect(update().code).toBe(0);
    expectNoChange(before, dockerBefore);
  });

  test("keeps 3 backups and 3 releases, and removes only the dropped release's images", () => {
    for (const v of [A, B, C, "2026.10.21-1", "2026.10.22-1"]) {
      i.publish(v);
      expect(update().code).toBe(0);
    }
    expect(backups()).toHaveLength(3);
    expect(readdirSync(join(i.dir, "update/releases")).sort()).toEqual([C, "2026.10.21-1", "2026.10.22-1"]);
    expect(docker()).toMatch(/image rm registry\.example\.test\/example\/studio\/worker@sha256:/);
  });
});

describe("./awesomic update refuses before anything changes", () => {
  beforeEach(() => {
    i.publish(A);
    expect(update().code).toBe(0);
  });

  const refuses = (prepare: () => void, message: string, pulled = false) => {
    prepare();
    const before = i.snapshot();
    const dockerBefore = docker();
    const result = update();
    expect(result.code).toBe(1);
    expect(updateLog()).toContain(message);
    expectNoChange(before, dockerBefore, pulled);
  };

  test("bad release.json signature: no file is even downloaded", () => {
    refuses(() => {
      i.publish(B);
      writeFileSync(join(i.fake, "feed/latest/download/release.json.bundle"), "signed:0000");
    }, "refused release.json signature does not verify");
    expect(i.fakeLog("curl.log")).not.toContain(`download/v${B}/`);
  });

  test("a signed feed in any other shape", () => {
    refuses(
      () => i.publish(B, { feedText: (t) => t.replace('"revoked": []', '"revoked": [],\n  "extra": "x"') }),
      "is not a valid release feed",
    );
  });

  test("an image outside the trusted registry", () => {
    refuses(
      () => i.publish(B, { feedText: (t) => t.replaceAll("registry.example.test", "evil.example.test") }),
      "is not a valid release feed",
    );
  });

  test("a file that does not match its sha256", () => {
    refuses(() => {
      i.publish(B);
      writeFileSync(join(i.fake, `feed/download/v${B}/Caddyfile.selfhost`), "tampered\n");
    }, "Caddyfile.selfhost does not match release.json");
  });

  test("an image whose signature does not verify (tampered digest)", () => {
    refuses(() => {
      const feed = i.publish(B);
      i.touch("unsigned", `${feed.images[1].repository}@${feed.images[1].digest}\n`);
    }, "is not signed by the trusted release workflow");
  });

  test("disk full: not enough room for a backup", () => {
    refuses(() => {
      i.publish(B);
      i.touch("free-kb", "1000");
    }, "not enough disk space for a backup");
  });

  test("the backup fails part-way: the partial dump is removed", () => {
    refuses(
      () => {
        i.publish(B);
        i.touch("pg-dump-fails");
      },
      "the database backup failed",
      true,
    );
    expect(readdirSync(join(i.dir, "backups"))).toEqual([]);
  });

  test("a revoked newest release is never installed", () => {
    i.publish(B, { revoked: [B] });
    const before = i.snapshot();
    const dockerBefore = docker();
    expect(update().code).toBe(0);
    expect(updateLog()).toContain(`up to date on ${A}`);
    expectNoChange(before, dockerBefore);
  });

  test("a missing or edited update/trust", () => {
    refuses(() => {
      i.publish(B);
      writeFileSync(join(i.dir, "update/trust"), "feed http://evil.example.test/releases\n");
    }, "update/trust is missing or invalid");
  });
});

describe("./awesomic update rolls back by itself", () => {
  test("N fails health: images and files of N-1 come back, the backup stays", () => {
    i.publish(A);
    update();
    const before = i.snapshot();
    i.publish(B);
    i.touch("bad-versions", `${B}\n`);
    const result = update();
    expect(result.code).toBe(1);
    expect(i.snapshot()).toEqual(before);
    expect(docker()).toContain("up -d --force-recreate");
    expect(i.fakeLog("running").trim()).toBe(A);
    expect(updateLog()).toContain(`health ${B} did not become healthy; rolling back to ${A}`);
    expect(updateLog()).toContain(`rollback back on ${A}`);
    expect(backups()).toHaveLength(1);
    expect(docker()).not.toContain("pg_restore");
    expect(i.has("update/state")).toBe(false);
  });

  test("a revoked running release goes back to the newest kept good one", () => {
    installAThenB();
    i.publish(B, { revoked: [B] });
    expect(update().code).toBe(0);
    expect(updateLog()).toContain(`revoked ${B} is revoked; going back to ${A}`);
    expect(pin("AWESOMIC_VERSION")).toBe(A);
    expect(i.read("docker-compose.selfhost.yml")).toBe(releaseFile("docker-compose.selfhost.yml", A));
    expect(i.fakeLog("running").trim()).toBe(A);
    expect(backups().some((name) => name.endsWith(`-${B}.dump`))).toBe(true);
  });

  test("revoked with no good release kept: stays put and says why", () => {
    i.publish(A);
    update();
    i.publish(A, { revoked: [A] });
    const before = i.snapshot();
    expect(update().code).toBe(1);
    expect(updateLog()).toContain("no earlier good release is kept");
    expect(i.snapshot()).toEqual(before);
  });

  test("a tampered kept release is refused, never installed", () => {
    installAThenB();
    writeFileSync(join(i.dir, `update/releases/${A}/files/awesomic`), "#!/bin/sh\necho owned\n");
    i.publish(B, { revoked: [B] });
    expect(update().code).toBe(1);
    expect(updateLog()).toContain("awesomic does not match release.json");
    expect(pin("AWESOMIC_VERSION")).toBe(B);
  });

  test("an update killed mid-swap is undone on the next run, then retried", () => {
    i.publish(A);
    update();
    const before = i.snapshot();
    i.publish(B);
    i.touch("kill-on-up");
    update();
    expect(i.has("update/state/in-progress")).toBe(true);
    expect(pin("AWESOMIC_VERSION")).toBe(B);
    rmLock();
    expect(update().code).toBe(1);
    expect(updateLog()).toContain(`recover the last update was interrupted; going back to ${A}`);
    expect(i.snapshot()).toEqual(before);
    expect(update().code).toBe(0);
    expect(pin("AWESOMIC_VERSION")).toBe(B);
  });

  test("when the rollback is unhealthy too, the marker stays and the next run tries again", () => {
    i.publish(A);
    update();
    i.publish(B);
    i.touch("bad-versions", `${A}\n${B}\n`);
    expect(update().code).toBe(2);
    expect(updateLog()).toContain(`rollback FAILED: ${A} is not healthy either`);
    expect(i.has("update/state/in-progress")).toBe(true);
    i.touch("bad-versions", "");
    expect(update().code).toBe(1);
    expect(pin("AWESOMIC_VERSION")).toBe(A);
    expect(i.has("update/state")).toBe(false);
  });
});

function rmLock() {
  // kill -9 skips the EXIT trap, so the lock is left with a dead pid; the next run takes it over.
  expect(i.has("update/.lock")).toBe(true);
}

describe("./awesomic update skips without side effects", () => {
  test("Docker down: one logged skip, exit 0, the next trigger retries", () => {
    i.publish(A);
    i.touch("docker-down");
    const result = update();
    expect(result.code).toBe(0);
    expect(updateLog().trim().split("\n")).toHaveLength(1);
    expect(updateLog()).toContain("skip Docker is not running");
    expect(docker().trim()).toBe("info");
  });

  test("another update holds the lock", () => {
    i.publish(A);
    mkdirSync(join(i.dir, "update/.lock"));
    writeFileSync(join(i.dir, "update/.lock/pid"), `${process.pid}\n`);
    expect(update().code).toBe(0);
    expect(updateLog()).toContain("skip another update is running");
    expect(i.has(".env")).toBe(false);
  });

  test("feed unreachable (or no release published yet): exit 4, which setup turns into a source build", () => {
    expect(update().code).toBe(4);
    expect(updateLog()).toContain("skip could not reach the release feed");
    expect(i.has(".env")).toBe(false);
  });

  test("no update/trust: exit 4, nothing downloaded", () => {
    i.publish(A);
    rmSync(join(i.dir, "update/trust"));
    expect(update().code).toBe(4);
    expect(updateLog()).toContain("skip update/trust is missing");
    expect(i.fakeLog("curl.log")).toBe("");
  });

  test("a source build is never replaced without a backup: refused, nothing changed", () => {
    i.publish(A);
    writeFileSync(join(i.dir, ".env"), "AWESOMIC_HTTP_PORT=8080\nAWESOMIC_WORKER_IMAGE=awesomic-source/worker:local\n");
    const before = i.snapshot();
    const dockerBefore = docker();
    expect(update().code).toBe(1);
    expect(updateLog()).toContain("refused this Studio runs images built from source");
    expectNoChange(before, dockerBefore);
  });

  test("takes no options (there is no check-only or off mode)", () => {
    expect(i.run(["update", "--check"]).code).toBe(2);
  });
});
