// A throwaway Awesomic install for `./awesomic` tests: the real script and compose file, a fixture
// update/trust, a static release feed built with AU1's serializer, and fake `docker`, `cosign`,
// `pg_dump`, `curl`, `df`, `sleep`, `systemctl`, `crontab`, `id`, `uname` on PATH. Every other tool
// the script may use is an allowlisted link to the host's own copy, so a new host dependency fails
// the tests. The live run against real Docker is the verification runner's (plan S15/S16).
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RELEASE_FILES,
  RELEASE_IMAGES,
  type ReleaseFeed,
  serializeReleaseFeed,
} from "../worker-engine/src/shared/release-feed.ts";

export const repo = join(import.meta.dir, "..");
export const FEED = "https://updates.example.test/releases";
export const REGISTRY = "registry.example.test/example/studio";
export const IDENTITY =
  "^https://github\\.com/example/studio/\\.github/workflows/release\\.yml@refs/tags/(revoke/)?v[0-9]";
export const ISSUER = "https://token.actions.githubusercontent.com";

/** Host tools `./awesomic` may use (POSIX plus bash); anything else must be faked or added here on purpose. */
export const HOST_TOOLS = [
  "bash",
  "cat",
  "cp",
  "mv",
  "rm",
  "mkdir",
  "chmod",
  "date",
  "grep",
  "sed",
  "awk",
  "tr",
  "cut",
  "head",
  "tail",
  "sort",
  "wc",
  "ls",
  "od",
  "mktemp",
  "dirname",
  "basename",
  "sha256sum",
];

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

const FAKE_DOCKER = `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$FAKE_DIR/docker.log"
case "$1" in
  info) [ ! -f "$FAKE_DIR/docker-down" ]; exit ;;
  pull) [ ! -f "$FAKE_DIR/pull-fails" ]; exit ;;
  image) exit 0 ;;
  run)
    shift; work=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --rm) shift ;;
        --network) shift 2 ;;
        -v) case "$2" in *:/work:ro) work="\${2%:/work:ro}" ;; esac; shift 2 ;;
        *) break ;;
      esac
    done
    # The real cosign image runs as uid 65532, so it reads /work only when others may.
    if [ -n "$work" ]; then
      for f in "$work" "$work/release.json" "$work/release.json.bundle" "$work/trust.key"; do
        [ ! -e "$f" ] && continue
        others="$(ls -ld "$f" | cut -c8-10)"
        [ "\${others:0:1}" = r ] && { [ ! -d "$f" ] || [ "\${others:2:1}" = x ]; } ||
          { echo "open $f: permission denied" >&2; exit 1; }
      done
    fi
    printf '%s\\n' "$1" >>"$FAKE_DIR/cosign-images.log"; shift
    args=(); for a in "$@"; do args+=("\${a//\\/work/$work}"); done
    exec cosign "\${args[@]}" ;;
  compose)
    [ "$2" = version ] && exit "\${FAKE_VERSION_EXIT:-0}"
    root="$(dirname "$3")"; shift 3
    running() { cat "$FAKE_DIR/running" 2>/dev/null; }
    case "$*" in
      "-f $root/docker-compose.build.yml build") exit "\${FAKE_BUILD_EXIT:-0}" ;;
      "up -d"*)
        [ -f "$FAKE_DIR/kill-on-up" ] && { rm -f "$FAKE_DIR/kill-on-up"; kill -9 "$PPID"; exit 1; }
        sed -n 's/^AWESOMIC_VERSION=//p' "$root/.env" | tail -n 1 >"$FAKE_DIR/running"; exit 0 ;;
      "stop worker") sha256sum "$root/docker-compose.selfhost.yml" "$root/.env" 2>/dev/null >"$FAKE_DIR/at-stop"; exit 0 ;;
      "exec -T postgres pg_dump -Fc -U worker worker_engine")
        [ -f "$FAKE_DIR/pg-dump-fails" ] && { printf 'PGDMP partial'; exit 1; }
        printf 'PGDMP fake dump of %s' "$(running)"; exit 0 ;;
      "exec -T worker curl -sf http://localhost:3000/health")
        v="$(running)"; grep -qx "$v" "$FAKE_DIR/bad-versions" 2>/dev/null && exit 22
        printf '{"status":"healthy","services":{},"version":"%s"}' "$v"; exit 0 ;;
      "logs --no-color --since "*" worker")
        # The staging directory's mode while worker.log (which can carry the setup code) is written.
        for d in "$root"/update/staging.*; do [ -d "$d" ] && ls -ld "$d" | cut -c1-10 >>"$FAKE_DIR/staging-modes"; done
        printf '{"level":"info","msg":"Worker Engine ready","event":"worker.started","version":"%s"}\\n' "$(running)"; exit 0 ;;
      "exec -T worker sh -c cat "*) printf '%s' "\${FAKE_CODE:-}"; exit 0 ;;
      "exec -T worker bun run scripts/create-admin.ts --signin-code")
        [ -n "\${FAKE_SIGNIN_CODE:-}" ] && printf 'AWESOMIC_SIGNIN_CODE=%s\\n' "$FAKE_SIGNIN_CODE"
        [ -z "\${FAKE_SIGNIN_CODE:-}" ] && echo "No owner account yet: open the setup link instead" >&2
        exit "\${FAKE_CREATE_EXIT:-0}" ;;
      "exec -T worker bun run scripts/create-admin.ts "*) cat >"$FAKE_DIR/stdin"; exit "\${FAKE_CREATE_EXIT:-0}" ;;
    esac ;;
esac
exit 99
`;

// "Signature" = the bundle holds signed:<sha256 of the blob>; an image is signed unless listed.
const FAKE_COSIGN = `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$FAKE_DIR/cosign.log"
case "$1" in
  verify-blob)
    bundle=""; for ((i = 1; i <= $#; i++)); do [ "\${!i}" = --bundle ] && { j=$((i + 1)); bundle="\${!j}"; }; done
    blob="\${!#}"
    [ "$(cat "$bundle")" = "signed:$(sha256sum "$blob" | cut -d' ' -f1)" ] ;;
  verify) ! grep -qxF "\${!#}" "$FAKE_DIR/unsigned" 2>/dev/null ;;
  *) exit 99 ;;
esac
`;

const FAKE_CURL = `#!/usr/bin/env bash
printf '%s\\n' "\${!#}" >>"$FAKE_DIR/curl.log"
out=""; for ((i = 1; i <= $#; i++)); do [ "\${!i}" = -o ] && { j=$((i + 1)); out="\${!j}"; }; done
url="\${!#}"
src="$FAKE_DIR/feed/\${url#${FEED}/}"
[ -f "$src" ] || exit 22
cp "$src" "$out"
`;

const FAKES: Record<string, string> = {
  docker: FAKE_DOCKER,
  cosign: FAKE_COSIGN,
  curl: FAKE_CURL,
  df: `#!/usr/bin/env bash\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "fake 99999999 1 $(cat "$FAKE_DIR/free-kb" 2>/dev/null || echo 99999999) 1% /"\n`,
  sleep: "#!/usr/bin/env bash\nexit 0\n",
  systemctl: `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>"$FAKE_DIR/systemctl.log"\n[ -f "$FAKE_DIR/systemd" ]\n`,
  loginctl: "#!/usr/bin/env bash\nexit 0\n",
  crontab: `#!/usr/bin/env bash\nif [ "$1" = -l ]; then cat "$FAKE_DIR/crontab" 2>/dev/null; else cat >"$FAKE_DIR/crontab"; fi\n`,
  launchctl: `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>"$FAKE_DIR/launchctl.log"\n`,
  id: `#!/usr/bin/env bash\ncase "$1" in -u) echo 1000 ;; -un) echo tester ;; esac\n`,
  uname: `#!/usr/bin/env bash\ncat "$FAKE_DIR/uname" 2>/dev/null || echo Linux\n`,
};

export interface FakeInstall {
  dir: string;
  fake: string;
  run(args: string[], env?: Record<string, string>, stdin?: string): { code: number; out: string; err: string };
  publish(
    version: string,
    options?: { revoked?: string[]; latest?: boolean; feedText?: (text: string) => string },
  ): ReleaseFeed;
  read(path: string): string;
  has(path: string): boolean;
  fakeLog(name: string): string;
  touch(name: string, content?: string): void;
  snapshot(): Record<string, string>;
  cleanup(): void;
}

/** The host files a release ships, marked with their version so a swap is visible. */
export function releaseFile(path: (typeof RELEASE_FILES)[number], version: string): string {
  if (path === "awesomic")
    return readFileSync(join(repo, "awesomic"), "utf8").replace(
      "\nset -euo pipefail\n",
      `\n# release ${version}\nset -euo pipefail\n`,
    );
  return `# ${path} of release ${version}\n`;
}

export function createFakeInstall(): FakeInstall {
  const dir = mkdtempSync(join(tmpdir(), "awesomic-install-"));
  const fake = join(dir, ".fake");
  const bin = join(fake, "bin");
  for (const path of [bin, join(dir, "worker-engine"), join(dir, "update")]) mkdirSync(path, { recursive: true });
  for (const tool of HOST_TOOLS) {
    const real = Bun.which(tool);
    if (!real) throw new Error(`test host lacks ${tool}`);
    symlinkSync(real, join(bin, tool));
  }
  for (const [name, text] of Object.entries(FAKES)) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  for (const path of [
    "awesomic",
    "docker-compose.selfhost.yml",
    "docker-compose.build.yml",
    "Caddyfile.selfhost",
    "worker-engine/.env.example",
  ]) {
    copyFileSync(join(repo, path), join(dir, path));
  }
  chmodSync(join(dir, "awesomic"), 0o755);
  writeFileSync(
    join(dir, "update/trust"),
    `# fixture\nfeed ${FEED}\nregistry ${REGISTRY}\nidentity ${IDENTITY}\nissuer ${ISSUER}\n`,
  );

  const file = (path: string) => join(dir, path);
  const install: FakeInstall = {
    dir,
    fake,
    run(args, env = {}, stdin) {
      const result = Bun.spawnSync([join(bin, "bash"), file("awesomic"), ...args], {
        cwd: dir,
        env: { PATH: bin, HOME: dir, FAKE_DIR: fake, ...env },
        stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
      });
      return { code: result.exitCode ?? -1, out: result.stdout.toString(), err: result.stderr.toString() };
    },
    publish(version, options = {}) {
      const files = RELEASE_FILES.map((path) => {
        const text = releaseFile(path, version);
        mkdirSync(join(fake, "feed/download", `v${version}`), { recursive: true });
        writeFileSync(join(fake, "feed/download", `v${version}`, path), text);
        return { path, sha256: sha256(text) };
      });
      const images = RELEASE_IMAGES.map((name) => ({
        name,
        repository: `${REGISTRY}/${name}`,
        digest: `sha256:${sha256(`${version}/${name}`)}`,
      }));
      const feed: ReleaseFeed = { version, images, files, revoked: options.revoked ?? [] };
      if (options.latest !== false) {
        const text = (options.feedText ?? ((t) => t))(serializeReleaseFeed(feed));
        mkdirSync(join(fake, "feed/latest/download"), { recursive: true });
        writeFileSync(join(fake, "feed/latest/download/release.json"), text);
        writeFileSync(join(fake, "feed/latest/download/release.json.bundle"), `signed:${sha256(text)}`);
      }
      return feed;
    },
    read: (path) => readFileSync(file(path), "utf8"),
    has: (path) => existsSync(file(path)),
    fakeLog: (name) => (existsSync(join(fake, name)) ? readFileSync(join(fake, name), "utf8") : ""),
    touch: (name, content = "") => writeFileSync(join(fake, name), content),
    snapshot: () =>
      Object.fromEntries(
        [...RELEASE_FILES, ".env"].map((path) => [
          path,
          existsSync(file(path)) ? readFileSync(file(path), "utf8") : "<absent>",
        ]),
      ),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
  return install;
}
