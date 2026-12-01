// worker-engine/src/sandbox/image/manifest.ts
/**
 * Source of truth for what the sandbox base image needs.
 * Snapshot builder reads this. In-sandbox MCP bundles run from SANDBOX_MCP_DIR.
 */

import { instanceDefaults } from "../../shared/instance-defaults.ts";

export const SANDBOX_WORKSPACE = "/vercel/sandbox";
/** Host checkout source uploaded and compiled into the Vercel base snapshot. */
export const SANDBOX_FS_CONFINEMENT_SOURCE = "native/fs-confinement/somic-fs-confinement.c";
/** Ephemeral build input; removed before the base snapshot is created. */
export const SANDBOX_FS_CONFINEMENT_STAGED_SOURCE = "/tmp/somic-fs-confinement.c";
/** Build-only packages removed after the pinned static launcher is installed. */
export const SANDBOX_FS_CONFINEMENT_BUILD_PACKAGES = ["gcc", "glibc-static"] as const;

/** Env vars that orchestrator forwards into sandbox at acquire-time. NEVER includes API keys. */
export const FORWARD_ENV_KEYS = [
  // Codex CLI uses this to talk to the host proxy; value injected per-acquire
  "OPENAI_BASE_URL",
  // Per-sandbox proxy bearer token; rotated per sandbox
  "SOMIC_PROXY_TOKEN",
] as const;

/** Bun version pinned in the snapshot. Bump when you update Bun on host. */
export const SANDBOX_BUN_VERSION = "1.2.x";

/**
 * bun.sh/install leaves `bunx` as an absolute link to the build user's
 * `$HOME/.bun/bin/bun`. Copied verbatim into the root-owned runtime tree, it
 * points into a home no chat user can enter, so `bunx` is "command not found"
 * for every agent while `bun` works. Relink it next to `bun` before the copy.
 */
export const SANDBOX_BUNX_RELINK_COMMAND =
  'ln -sfn bun "$HOME/.bun/bin/bunx" && test "$(readlink "$HOME/.bun/bin/bunx")" = bun';

/** Node.js runtime required by the Codex, Claude, and OpenCode CLI launchers.
 * Shared with the DigitalOcean runner so both sandbox backends execute the
 * same `#!/usr/bin/env node` entrypoints with one pinned, attested binary. */
export const SANDBOX_NODE_VERSION = "24.18.0";
export const SANDBOX_NODE_LINUX_X64_TAR_GZ_SHA256 = "783130984963db7ba9cbd01089eaf2c2efb055c7c1693c943174b967b3050cb8";
/** Root-owned CA bundle for native Vercel provider commands and repo-owned
 * Compose sidecars that mount it read-only to trust the host proxy. */
export const SANDBOX_CA_BUNDLE_PATH = "/opt/awesomic/ca-bundle.crt";

/** Codex CLI version pinned in the snapshot. Keep aligned with the host
 *  `@openai/codex-sdk` pin (it depends on the matching `@openai/codex` CLI). */
export const SANDBOX_CODEX_VERSION = "0.160.0";

/** Claude Code CLI version pinned in the snapshot — the in-sandbox Claude runtime.
 *  Runs headless (`claude -p --output-format stream-json`) against the host
 *  /proxy/anthropic so the Claude PROCESS is isolated in the microVM (not the host). */
export const SANDBOX_CLAUDE_VERSION = "2.1.322";

/** OpenCode CLI version pinned in the snapshot (npm `opencode-ai`) — the in-sandbox
 *  OpenCode/GLM runtime. Runs `opencode run --format json` against the host
 *  /proxy/openrouter broker. Pinned to the version the adapter's `--format json`
 *  stream parsing and live smoke were verified against — bump deliberately and
 *  re-smoke the event stream, not as a routine dep refresh. */
export const SANDBOX_OPENCODE_VERSION = "1.3.2";

/** cursor-agent version pinned in the snapshot. Cursor's installer
 *  (`cursor.com/install`) is NOT versioned — it always drops the latest build and
 *  hardcodes that version in its download URL. Leaving it unpinned means every
 *  snapshot rebuild silently tracks Cursor's newest release: the 2026-07-24 prod
 *  rebuild picked up `2026.07.23-e383d2b` while dev stayed on an older build,
 *  making the production "no progress" failure impossible to compare reliably.
 *  Pinning removes version drift; it does not prove or fix the broker stream.
 *  Bump deliberately and re-smoke a full cursor turn, not as a routine refresh.
 *  The snapshot builder rewrites the installer's version to this value. */
export const SANDBOX_CURSOR_AGENT_VERSION = "2026.07.20-8cc9c0b";

/** SHA-256 of `downloads.cursor.com/lab/<SANDBOX_CURSOR_AGENT_VERSION>/linux/x64/agent-cli-package.tar.gz`.
 *  The nightly Cursor model inventory workflow installs only this verified archive
 *  on the shared CI runner, never the unversioned installer. Bump with the version. */
export const SANDBOX_CURSOR_AGENT_LINUX_X64_SHA256 = "6e9f17247ffeb5f8f7e2246b4bcd6bb26cb2d5a9f9a4b0012c9a80d868ed25b4";

/** Amazon Linux 2023 does not publish `docker-compose-plugin`. Install the
 * upstream Docker CLI plugin as one immutable, checksummed x86_64 binary. */
export const SANDBOX_DOCKER_COMPOSE_VERSION = "5.1.4";
export const SANDBOX_DOCKER_COMPOSE_LINUX_X64_SHA256 =
  "33b208d7e76639db742fae84b966cc01dacae58ca3fc4dabbc907045aefdf0c4";
export const SANDBOX_DOCKER_COMPOSE_INSTALL_COMMAND = `set -eu; compose_stage=$(mktemp /tmp/somic-docker-compose.XXXXXX); cleanup() { rm -f -- "$compose_stage"; }; trap cleanup EXIT; curl -fsSL https://github.com/docker/compose/releases/download/v${SANDBOX_DOCKER_COMPOSE_VERSION}/docker-compose-linux-x86_64 -o "$compose_stage"; printf '${SANDBOX_DOCKER_COMPOSE_LINUX_X64_SHA256}  %s\n' "$compose_stage" | sha256sum -c -; sudo install -d -o root -g root -m 0755 /usr/local/lib/docker/cli-plugins; sudo install -o root -g root -m 0755 "$compose_stage" /usr/local/lib/docker/cli-plugins/docker-compose; test "$(docker compose version --short)" = "${SANDBOX_DOCKER_COMPOSE_VERSION}"; cleanup; trap - EXIT`;

/** General-purpose binaries available to native Vercel provider commands.
 *  `poppler-utils` carries `pdftoppm`, which Claude Code's own Read tool shells
 *  out to for a PDF: without it an attached PDF cannot be read at all.
 *  `python3-pillow` and `python3-numpy` are Pillow and NumPy for the base
 *  `python3` (the image has no pip, so popular modules are baked here),
 *  `postgresql18` is only the client (`psql`, `pg_dump`; newest major, so it
 *  reads older servers too) and `iproute` carries `ss` -- no server package.
 *  `ImageMagick` is ImageMagick 6 (`identify`, `convert`, `mogrify`; IM6 has
 *  no `magick` command); its libraries read PDFs through the Ghostscript
 *  library, without a `gs` binary. */
export const SANDBOX_SYSTEM_PACKAGES = [
  "unzip",
  "tar",
  "xz",
  "python3",
  "file",
  "xxd",
  "docker",
  "git",
  "jq",
  "bc",
  "rsync",
  "poppler-utils",
  "python3-pillow",
  "python3-numpy",
  "postgresql18",
  "iproute",
  "ImageMagick",
] as const;

/** Exact build-only resources. The builder removes all of them before taking
 * the snapshot so a later provider command starts Docker deliberately. */
export const SANDBOX_NATIVE_DOCKER_COMPOSE_SMOKE_FILE = "/tmp/somic-native-compose-ca-smoke.yml";
export const SANDBOX_NATIVE_DOCKER_PID_FILE = "/var/run/somic-native-dockerd.pid";
export const SANDBOX_NATIVE_DOCKER_SOCKET = "/var/run/docker.sock";
export const SANDBOX_NATIVE_DOCKER_LOG = "/tmp/somic-native-dockerd.log";

/** Native Docker/Compose proof: an actual temporary sidecar reads the CA from
 * a read-only bind mount. Docker lifecycle and cleanup stay in snapshot-builder
 * rather than becoming a provider-side helper or nested runtime. */
export const SANDBOX_NATIVE_DOCKER_COMPOSE_CA_CONTRACT = [
  "set -eu",
  `test -f ${SANDBOX_CA_BUNDLE_PATH}`,
  `test ! -L ${SANDBOX_CA_BUNDLE_PATH}`,
  `test -s ${SANDBOX_CA_BUNDLE_PATH}`,
  "docker --version >/dev/null",
  "docker compose version >/dev/null",
  `cat > ${SANDBOX_NATIVE_DOCKER_COMPOSE_SMOKE_FILE} <<'YAML'\nservices:\n  ca-smoke:\n    image: busybox:1.36\n    volumes:\n      - ${SANDBOX_CA_BUNDLE_PATH}:/etc/ssl/certs/awesomic-proxy-ca.crt:ro\n    command:\n      - sh\n      - -lc\n      - >-\n        test -f /etc/ssl/certs/awesomic-proxy-ca.crt && test ! -L /etc/ssl/certs/awesomic-proxy-ca.crt && test -s /etc/ssl/certs/awesomic-proxy-ca.crt && sha256sum /etc/ssl/certs/awesomic-proxy-ca.crt >/dev/null && ! touch /etc/ssl/certs/awesomic-proxy-ca.crt\nYAML`,
  `docker compose -f ${SANDBOX_NATIVE_DOCKER_COMPOSE_SMOKE_FILE} run --rm --no-deps ca-smoke`,
].join("; ");

/**
 * BtbN's FFmpeg 8.1 static build, mirrored under its digest in the operator's
 * public asset storage (`instance-defaults.ts`) so upstream release retention
 * cannot break a later snapshot rebuild. The archive digest remains the final
 * trust boundary.
 */
export const SANDBOX_FFMPEG_ARCHIVE_URL = instanceDefaults.sandboxFfmpegArchiveUrl;
export const SANDBOX_FFMPEG_ARCHIVE_SHA256 = "c86e5d9a6cdd824a0b1f220ebc43c57dec129df3252376988730a091d19be4ce";
/** Upstream build id, also the archive's top-level directory name. */
export const SANDBOX_FFMPEG_VERSION = "n8.1.2-44-g7c533d0f86";
const SANDBOX_FFMPEG_ARCHIVE_ROOT = `ffmpeg-${SANDBOX_FFMPEG_VERSION}-linux64-gpl-8.1`;

/** Download, checksum, extract only the two approved binaries, then clean up. */
export const SANDBOX_FFMPEG_INSTALL_COMMAND = `set -eu; tool_root=$(mktemp -d /tmp/somic-ffmpeg.XXXXXX); cleanup() { if [ -d "$tool_root" ]; then rm -r -- "$tool_root"; fi; }; trap cleanup EXIT; archive="$tool_root/ffmpeg.tar.xz"; curl -fsSL ${SANDBOX_FFMPEG_ARCHIVE_URL} -o "$archive"; printf '${SANDBOX_FFMPEG_ARCHIVE_SHA256}  %s\n' "$archive" | sha256sum -c -; tar -xJf "$archive" --strip-components=2 -C "$tool_root" "${SANDBOX_FFMPEG_ARCHIVE_ROOT}/bin/ffmpeg" "${SANDBOX_FFMPEG_ARCHIVE_ROOT}/bin/ffprobe"; sudo install -m 0755 "$tool_root/ffmpeg" /usr/local/bin/ffmpeg; sudo install -m 0755 "$tool_root/ffprobe" /usr/local/bin/ffprobe; cleanup; trap - EXIT`;

/**
 * ripgrep, the `rg` binary opencode's built-in `grep` and `glob` tools shell out
 * to. Amazon Linux 2023 publishes no `ripgrep` package -- `dnf install ripgrep`
 * fails with "Unable to find a match" (measured 2026-08-25 in a snapshot build),
 * so this follows the same pinned-release path as docker-compose and ffmpeg
 * rather than the distro package list.
 *
 * Why it matters (measured 2026-08-25 in a real Vercel sandbox): with no `rg` on
 * PATH, opencode does not degrade -- it downloads and extracts its own copy on
 * first use, and that extraction fails, so `grep` and `glob` both return
 * RipgrepExtractionFailedError while `webfetch` on the same turn works. Egress is
 * NOT the cause: the sandbox policy allows domain `*` with only IMDS/loopback/
 * RFC1918 denies, and https://github.com/ answers 200 from inside the VM. Baking
 * `rg` means the runtime fallback never runs at all (GitHub issue #2207).
 *
 * The musl target is deliberate: it is statically linked, so the binary does not
 * depend on the sandbox glibc.
 */
export const SANDBOX_RIPGREP_VERSION = "15.2.0";
export const SANDBOX_RIPGREP_ARCHIVE_SHA256 = "33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c";
const SANDBOX_RIPGREP_ARCHIVE_ROOT = `ripgrep-${SANDBOX_RIPGREP_VERSION}-x86_64-unknown-linux-musl`;
export const SANDBOX_RIPGREP_ARCHIVE_URL = `https://github.com/BurntSushi/ripgrep/releases/download/${SANDBOX_RIPGREP_VERSION}/${SANDBOX_RIPGREP_ARCHIVE_ROOT}.tar.gz`;

/** Download, checksum, extract only the `rg` binary, assert the pin, clean up. */
export const SANDBOX_RIPGREP_INSTALL_COMMAND = `set -eu; tool_root=$(mktemp -d /tmp/somic-ripgrep.XXXXXX); cleanup() { if [ -d "$tool_root" ]; then rm -r -- "$tool_root"; fi; }; trap cleanup EXIT; archive="$tool_root/ripgrep.tar.gz"; curl -fsSL ${SANDBOX_RIPGREP_ARCHIVE_URL} -o "$archive"; printf '${SANDBOX_RIPGREP_ARCHIVE_SHA256}  %s\n' "$archive" | sha256sum -c -; tar -xzf "$archive" --strip-components=1 -C "$tool_root" "${SANDBOX_RIPGREP_ARCHIVE_ROOT}/rg"; sudo install -m 0755 "$tool_root/rg" /usr/local/bin/rg; rg --version | grep -qF 'ripgrep ${SANDBOX_RIPGREP_VERSION}'; cleanup; trap - EXIT`;

/**
 * The GitHub CLI. Agents on GitHub tasks reach for `gh` first; without it the
 * call fails with "gh: command not found" (Production, 7 days to 2026-11-04: 9
 * chats), and some agents then download their own unverified copy into the
 * project. Amazon Linux 2023 publishes no `gh` package, so this follows the
 * pinned-release path ripgrep uses: the official static build, checksummed,
 * installed root-owned, and its version asserted at build time.
 *
 * Auth needs nothing new: gh reads `$GH_TOKEN`, which every provider's turn env
 * already carries when the sender's GitHub is connected (`gitCredentialEnvironment`).
 */
export const SANDBOX_GH_VERSION = "2.103.3";
export const SANDBOX_GH_ARCHIVE_SHA256 = "4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d";
const SANDBOX_GH_ARCHIVE_ROOT = `gh_${SANDBOX_GH_VERSION}_linux_amd64`;
export const SANDBOX_GH_ARCHIVE_URL = `https://github.com/cli/cli/releases/download/v${SANDBOX_GH_VERSION}/${SANDBOX_GH_ARCHIVE_ROOT}.tar.gz`;

/** Download, checksum, extract only the `gh` binary, install it root-owned, assert the pin, clean up. */
export const SANDBOX_GH_INSTALL_COMMAND = `set -eu; tool_root=$(mktemp -d /tmp/somic-gh.XXXXXX); cleanup() { if [ -d "$tool_root" ]; then rm -r -- "$tool_root"; fi; }; trap cleanup EXIT; archive="$tool_root/gh.tar.gz"; curl -fsSL ${SANDBOX_GH_ARCHIVE_URL} -o "$archive"; printf '${SANDBOX_GH_ARCHIVE_SHA256}  %s\n' "$archive" | sha256sum -c -; tar -xzf "$archive" --strip-components=2 -C "$tool_root" "${SANDBOX_GH_ARCHIVE_ROOT}/bin/gh"; sudo install -o root -g root -m 0755 "$tool_root/gh" /usr/local/bin/gh; gh --version | grep -qF 'gh version ${SANDBOX_GH_VERSION} '; cleanup; trap - EXIT`;

/**
 * Build-time assertion for every general-purpose binary the snapshot claims to
 * bake. This is also the source of truth the runtime capability digest reads:
 * `vercelRuntimeCapabilityDigest` can only advertise a command whose key exists
 * here, so the digest cannot promise an agent something the build never proved.
 */
export const SANDBOX_TOOLCHAIN_SMOKE_PROBES = {
  python3: "python3 --version",
  python: "python --version",
  file: "file --version",
  xxd: "xxd -v",
  ffmpeg: "ffmpeg -version",
  ffprobe: "ffprobe -version",
  rg: "rg --version",
  git: "git --version",
  gh: "gh --version",
  jq: "jq --version",
  bc: "bc --version",
  rsync: "rsync --version",
  pdfinfo: "pdfinfo -v",
  pdftotext: "pdftotext -v",
  pdftoppm: "pdftoppm -v",
  pil: 'python3 -c "import PIL; print(PIL.__version__)"',
  numpy: 'python3 -c "import numpy; print(numpy.__version__)"',
  psql: "psql --version",
  ss: "ss --version",
  // A PDF round trip: convert writes a PDF natively, reading it back needs the
  // Ghostscript library, and identify fails unless a real PNG comes out.
  imagemagick: "convert -size 8x8 xc:white pdf:- | convert pdf:- png:- | identify -",
} as const;

export const SANDBOX_TOOLCHAIN_SMOKE_COMMAND = Object.values(SANDBOX_TOOLCHAIN_SMOKE_PROBES).join(" && ");

// ─────────────── In-sandbox MCP bundles ───────────────
// browser/quality need NO host secret — only a headless browser + the agent's
// own workspace files. imagegen needs OpenRouter but reaches it through the host
// /proxy/openrouter broker (real key never enters the VM). templates and
// project_files are thin clients to host brokers so DB/storage/auth stay host-side.
// studio_plan and studio_docs are fully local and carry no host secret.

/** Playwright version for the in-sandbox chromium-headless-shell + playwright-core. */
export const SANDBOX_PLAYWRIGHT_VERSION = "1.52.0";
/** Where the bundled in-sandbox MCP servers + their playwright-core node_modules live. */
export const SANDBOX_MCP_DIR = "/opt/somic-mcp";
/** Descriptor-anchored image writer shipped beside the bundled imagegen MCP. */
export const SANDBOX_ANCHORED_IMAGE_WRITER_PATH = `${SANDBOX_MCP_DIR}/anchored-image-write.py`;
/** Root-owned bundled helper invoked only by the host broker to perform an
 * exact descriptor-relative workspace mutation before a durable DB commit. */
export const SANDBOX_PROJECT_FILES_ATTESTOR_PATH = `${SANDBOX_MCP_DIR}/project-files-workspace-attestor.js`;
/** PLAYWRIGHT_BROWSERS_PATH baked into the snapshot (chromium-headless-shell).
 *  Root-owned and read-only at runtime, and it holds only the revisions
 *  SANDBOX_PLAYWRIGHT_VERSION needs; the bundled MCP servers launch from it. */
export const SANDBOX_PW_BROWSERS_PATH = "/opt/somic-pw";
/**
 * PLAYWRIGHT_BROWSERS_PATH of every chat process on a Vercel VM: one browser
 * folder per chat, because each chat sees only its own /tmp (see
 * vercel-chat-launcher.ts). Chat preparation keeps it root-owned and sticky and
 * puts a root-owned link to every baked revision in it, so any Playwright of
 * SANDBOX_PLAYWRIGHT_VERSION -- the fallback package, the Python driver, or one
 * an agent installs itself -- launches the baked browser with no download, and
 * the chat can neither remove nor swap those links. A Playwright of another
 * version installs its own revision there with its own `playwright install`
 * (prod 2026-10-28: 1.59 asked for revision 1217). A single shared folder,
 * not one per package: prod 2026-10-30, an agent's own playwright-core 1.52
 * looked only inside its own package and found no browser.
 */
export const SANDBOX_AGENT_PLAYWRIGHT_BROWSERS_PATH = "/tmp/somic-playwright";
/** Root fallback searched by Node and Bun from every absolute agent cwd. */
export const SANDBOX_ROOT_NODE_MODULES_DIR = "/node_modules";
/** Install both task-facing Playwright packages without downloading a second browser. */
export const SANDBOX_PLAYWRIGHT_INSTALL_COMMAND = `mkdir -p ${SANDBOX_MCP_DIR} && cd ${SANDBOX_MCP_DIR} && bun init -y >/dev/null 2>&1 && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 bun add playwright@${SANDBOX_PLAYWRIGHT_VERSION} playwright-core@${SANDBOX_PLAYWRIGHT_VERSION}`;
/** Package whose `browsers.json` names the baked revisions. */
const SANDBOX_PLAYWRIGHT_CORE_DIR = `${SANDBOX_MCP_DIR}/node_modules/playwright-core`;
/**
 * Shell that seeds an existing Playwright browser folder `registry` (a quoted
 * shell word) with a link to every baked revision, and a `.links` entry naming
 * the baked package: a `playwright install` of any other version deletes every
 * browser no `.links` entry claims. Every seeded entry must belong to the user
 * running this; a link pointing anywhere else, or an entry someone else owns,
 * fails the command. The `.links` entry is written in `stage` -- a folder only
 * that user can write, on the same filesystem -- and renamed into place, so
 * nothing is ever opened inside `registry`, which the chat can write. No baked
 * revision, no link.
 */
export function bakedPlaywrightRegistrySeedCommand(registry: string, stage: string): string {
  const entry = `${registry}/.links/somic-baked-playwright-core`;
  const owned = (path: string) => `test "$(stat -c %u -- ${path})" = "$pw_self"`;
  return [
    'pw_self="$(id -u)"',
    `for pw_revision in ${SANDBOX_PW_BROWSERS_PATH}/*/; do test -d "$pw_revision" || continue; pw_revision="\${pw_revision%/}"; pw_link=${registry}/"\${pw_revision##*/}"; test -L "$pw_link" || ln -sT -- "$pw_revision" "$pw_link"; test "$(readlink -- "$pw_link")" = "$pw_revision"; ${owned('"$pw_link"')}; done`,
    `if ! { test -f ${entry} && test ! -L ${entry} && ${owned(entry)}; }; then pw_staged="$(mktemp ${stage}/.somic-baked-playwright-core.XXXXXX)"; printf "%s" ${SANDBOX_PLAYWRIGHT_CORE_DIR} > "$pw_staged"; chmod 0644 "$pw_staged"; mv -fT -- "$pw_staged" ${entry} || { rm -f -- "$pw_staged"; false; }; fi`,
    `test -f ${entry}; test ! -L ${entry}; ${owned(entry)}`,
  ].join("; ");
}
/** Expose the pinned packages through ancestor resolution while preserving nearer project dependencies. */
export const SANDBOX_PLAYWRIGHT_ROOT_EXPOSE_COMMAND = `sudo mkdir -p ${SANDBOX_ROOT_NODE_MODULES_DIR} && sudo ln -sfnT ${SANDBOX_MCP_DIR}/node_modules/playwright ${SANDBOX_ROOT_NODE_MODULES_DIR}/playwright && sudo ln -sfnT ${SANDBOX_MCP_DIR}/node_modules/playwright-core ${SANDBOX_ROOT_NODE_MODULES_DIR}/playwright-core`;
/** Launch, click, and screenshot with the `require`d package. The smoke runs it
 * with the root fallback under a seeded agent folder and under the MCP servers'
 * SANDBOX_PW_BROWSERS_PATH, and with a private copy of playwright-core (as an
 * agent's own install) under the seeded agent folder. */
export const playwrightLaunchSmoke = (specifier: string) =>
  `const { chromium } = require(${specifier}); const browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] }); const page = await browser.newPage(); await page.setContent("<button id=go onclick=\\"document.querySelector(&apos;output&apos;).textContent=&apos;clicked&apos;\\">Go</button><output>waiting</output>"); await page.click("#go"); if (await page.textContent("output") !== "clicked") throw new Error("Playwright interaction failed"); const png = await page.screenshot(); await browser.close(); if (png.length === 0) throw new Error("empty screenshot"); console.log("SNAPSHOT_PLAYWRIGHT_OK bytes=" + png.length);`;
/**
 * Nested-runtime smoke for package resolution, browser interaction, precedence,
 * and fixture cleanup. The project UUID matches snapshot-builder's confined
 * nested smoke authority; the fallback itself remains read-only in the tenant.
 */
export const SANDBOX_PLAYWRIGHT_SMOKE_COMMAND = `set -eu; project_root=/vercel/sandbox/artifacts/projects/11111111-1111-4111-8111-111111111111; smoke_root="$project_root/.snapshot-playwright-smoke"; smoke_dir="$smoke_root/nested"; temp_root=$(mktemp -d /tmp/somic-playwright-smoke.XXXXXX); temp_dir="$temp_root/unrelated/nested"; cleanup() { rm -rf -- "$smoke_root" "$temp_root"; }; trap cleanup EXIT; registry="$temp_root/browsers"; mkdir -p "$smoke_dir" "$temp_dir" "$registry/.links"; ${bakedPlaywrightRegistrySeedCommand('"$registry"', '"$temp_root"')}; export PLAYWRIGHT_BROWSERS_PATH="$registry"; cd "$smoke_dir"; bun -e 'const pw = require("playwright"); const core = require("playwright-core"); if (!pw.chromium || !core.chromium) throw new Error("CJS Playwright resolution failed"); if (require("playwright/package.json").version !== "${SANDBOX_PLAYWRIGHT_VERSION}" || require("playwright-core/package.json").version !== "${SANDBOX_PLAYWRIGHT_VERSION}") throw new Error("Playwright version mismatch");'; bun -e 'const { createRequire } = await import("node:module"); const require = createRequire(import.meta.url); const pw = await import("playwright"); const core = await import("playwright-core"); if (!pw.chromium || !core.chromium) throw new Error("ESM Playwright resolution failed"); if (require("playwright/package.json").version !== "${SANDBOX_PLAYWRIGHT_VERSION}" || require("playwright-core/package.json").version !== "${SANDBOX_PLAYWRIGHT_VERSION}") throw new Error("ESM Playwright version mismatch");'; node -e 'const pw = require("playwright"); const core = require("playwright-core"); if (!pw.chromium || !core.chromium) throw new Error("Node CJS Playwright resolution failed");'; node --input-type=module -e 'const pw = await import("playwright"); const core = await import("playwright-core"); if (!pw.chromium || !core.chromium) throw new Error("Node ESM Playwright resolution failed");'; cd "$temp_dir"; bun -e 'const pw = require("playwright"); const core = require("playwright-core"); if (!pw.chromium || !core.chromium) throw new Error("nested fallback resolution failed");'; cd "$smoke_dir"; bun -e '${playwrightLaunchSmoke('"playwright"')}'; PLAYWRIGHT_BROWSERS_PATH=${SANDBOX_PW_BROWSERS_PATH} bun -e '${playwrightLaunchSmoke('"playwright"')}'; own="$temp_root/own"; mkdir -p "$own/node_modules"; cp -R ${SANDBOX_PLAYWRIGHT_CORE_DIR} "$own/node_modules/playwright-core"; cd "$own"; bun -e '${playwrightLaunchSmoke('process.cwd() + "/node_modules/playwright-core"')}'; cd "$smoke_dir"; mkdir -p "$smoke_dir/node_modules/playwright" "$smoke_dir/node_modules/playwright-core"; printf '{"name":"playwright","version":"0.0.0-local","main":"index.js"}\n' > "$smoke_dir/node_modules/playwright/package.json"; printf 'module.exports = { marker: "LOCAL_PLAYWRIGHT_WINS" };\n' > "$smoke_dir/node_modules/playwright/index.js"; printf '{"name":"playwright-core","version":"0.0.0-local","main":"index.js"}\n' > "$smoke_dir/node_modules/playwright-core/package.json"; printf 'module.exports = { marker: "LOCAL_PLAYWRIGHT_CORE_WINS" };\n' > "$smoke_dir/node_modules/playwright-core/index.js"; bun -e 'const pw = require("playwright"); const core = require("playwright-core"); if (pw.marker !== "LOCAL_PLAYWRIGHT_WINS" || core.marker !== "LOCAL_PLAYWRIGHT_CORE_WINS") throw new Error("project-local CJS dependencies did not win");'; bun -e 'const pw = await import("playwright"); const core = await import("playwright-core"); if (pw.default?.marker !== "LOCAL_PLAYWRIGHT_WINS" || core.default?.marker !== "LOCAL_PLAYWRIGHT_CORE_WINS") throw new Error("project-local ESM dependencies did not win");'; node -e 'if (require("playwright").marker !== "LOCAL_PLAYWRIGHT_WINS" || require("playwright-core").marker !== "LOCAL_PLAYWRIGHT_CORE_WINS") throw new Error("project-local Node CJS dependencies did not win");'; node --input-type=module -e 'const pw = await import("playwright"); const core = await import("playwright-core"); if (pw.default?.marker !== "LOCAL_PLAYWRIGHT_WINS" || core.default?.marker !== "LOCAL_PLAYWRIGHT_CORE_WINS") throw new Error("project-local Node ESM dependencies did not win");'; cleanup; test ! -e "$smoke_root"; test ! -e "$temp_root"; trap - EXIT`;
/**
 * Python packages for agent scripts. The image has no pip, so exact wheels are
 * checksummed and unpacked into one root-owned tree that a `.pth` file puts on
 * the base python3's path. A user-site or virtualenv install still comes first.
 *
 * Python Playwright (prod 2026-10-28: "No module named 'playwright'"): the
 * playwright wheel and its runtime dependencies greenlet, pyee and
 * typing_extensions. The wheel is pinned to SANDBOX_PLAYWRIGHT_VERSION: its
 * bundled driver is playwright-core of that version and finds the same baked
 * revisions through the agent's SANDBOX_AGENT_PLAYWRIGHT_BROWSERS_PATH, like
 * every other Playwright of that version. Measured 2026-10-28: about 131 MB
 * unpacked, 120 MB of it the driver's own Node binary.
 */
export const SANDBOX_PYTHON_PACKAGES_DIR = "/opt/somic-python";
export const SANDBOX_PYTHON_PLAYWRIGHT_WHEELS = [
  {
    url: `https://files.pythonhosted.org/packages/73/c6/8e27af9798f81465b299741ef57064c6ec1a31128ed297406469907dc5a4/playwright-${SANDBOX_PLAYWRIGHT_VERSION}-py3-none-manylinux1_x86_64.whl`,
    sha256: "d010124d24a321e0489a8c0d38a3971a7ca7656becea7656c9376bfea7f916d4",
  },
  {
    url: "https://files.pythonhosted.org/packages/6b/4c/f3de2a8de0e840ecb0253ad0dc7e2bb3747348e798ec7e397d783a3cb380/greenlet-3.2.4-cp39-cp39-manylinux_2_24_x86_64.manylinux_2_28_x86_64.whl",
    sha256: "c9913f1a30e4526f432991f89ae263459b1c64d1608c0d22a5c79c287b3c70df",
  },
  {
    url: "https://files.pythonhosted.org/packages/9b/4d/b9add7c84060d4c1906abe9a7e5359f2a60f7a9a4f67268b2766673427d8/pyee-13.0.0-py3-none-any.whl",
    sha256: "48195a3cddb3b1515ce0695ed76036b5ccc2ef3a9f963ff9f77aec0139845498",
  },
  {
    url: "https://files.pythonhosted.org/packages/18/67/36e9267722cc04a6b9f15c7f3441c2363321a3ea07da7ae0c0707beb2a9c/typing_extensions-4.15.0-py3-none-any.whl",
    sha256: "f0fa19c6845758ab08074a0cfa8b7aecb71c999ca73d62883bc25cc018c4e548",
  },
] as const;
/**
 * SciPy, OpenCV (`cv2`) and fontTools (prod 2026-10-30..11-03, after the NumPy
 * and Playwright fixes: "No module named 'scipy'" in 12 chats, 'cv2' in 10,
 * 'fontTools' in 5). Each is the newest release whose metadata accepts both the
 * base Python 3.9 and the archive's NumPy 1.21.1 (python3-numpy in
 * SANDBOX_SYSTEM_PACKAGES): SciPy 1.10.1 wants numpy>=1.19.5,<1.27 (1.11 wants
 * >=1.21.6), OpenCV 4.11.0.86 numpy>=1.19.3 (4.12 wants NumPy 2), fontTools
 * 4.60.2 Python >=3.9 (4.61 wants 3.10). opencv-python-headless has no GUI
 * backend, so it needs no X or GL libraries. No extras are baked.
 *
 * openpyxl, pypdf, CairoSVG and PyYAML (prod 2026-11-03..11-10: "No module
 * named" 'cairosvg' in 7 chats, 'openpyxl' 5, 'pypdf' 5, 'yaml' 4), each the
 * newest release that accepts Python 3.9, plus exactly the runtime dependencies
 * their metadata names: openpyxl 3.1.5 needs et_xmlfile; pypdf 6.21.4 (7.x
 * wants 3.10) needs typing_extensions>=4.0 on 3.9, already baked above;
 * CairoSVG 2.8.2 (2.9 wants 3.10) needs cairocffi, cssselect2 (0.8.0; 0.9
 * wants 3.10), defusedxml, tinycss2 (1.4.0; 1.5 wants 3.10), webencodings
 * (0.5.1) and Pillow (python3-pillow in SANDBOX_SYSTEM_PACKAGES); cairocffi
 * 1.7.1 needs cffi (2.0.0, the one native wheel besides PyYAML) and pycparser
 * (2.23; 2.24+ wants 3.10), and dlopens the image's libcairo.so.2, which
 * SANDBOX_CHROMIUM_LIBS ("cairo") installs before this step. PyYAML 6.0.3's
 * wheel carries its own libyaml. The base image had none of these modules.
 * Accepted risk: CairoSVG 2.8.2 carries two CPU-exhaustion advisories on
 * untrusted SVGs, CVE-2026-31899 (recursive <use>, fixed in 2.9.0) and
 * CVE-2026-107378 (quadratic path parsing, fixed in 2.9.1); both fixes need
 * Python 3.10, so 3.9 has no fixed release. A hostile SVG burns only the
 * chat's own sandbox until the turn times out, where the agent already runs
 * arbitrary code; no tenant boundary is crossed.
 */
export const SANDBOX_PYTHON_LIBRARY_WHEELS = [
  {
    url: "https://files.pythonhosted.org/packages/5d/30/b2a2a5bf1a3beefb7609fb871dcc6aef7217c69cef19a4631b7ab5622a8a/scipy-1.10.1-cp39-cp39-manylinux_2_17_x86_64.manylinux2014_x86_64.whl",
    sha256: "1b4735d6c28aad3cdcf52117e0e91d6b39acd4272f3f5cd9907c24ee931ad601",
  },
  {
    url: "https://files.pythonhosted.org/packages/dd/5c/c139a7876099916879609372bfa513b7f1257f7f1a908b0bdc1c2328241b/opencv_python_headless-4.11.0.86-cp37-abi3-manylinux_2_17_x86_64.manylinux2014_x86_64.whl",
    sha256: "0e0a27c19dd1f40ddff94976cfe43066fbbe9dfbb2ec1907d66c19caef42a57b",
  },
  {
    url: "https://files.pythonhosted.org/packages/79/6c/10280af05b44fafd1dff69422805061fa1af29270bc52dce031ac69540bf/fonttools-4.60.2-py3-none-any.whl",
    sha256: "73cf92eeda67cf6ff10c8af56fc8f4f07c1647d989a979be9e388a49be26552a",
  },
  {
    url: "https://files.pythonhosted.org/packages/c0/da/977ded879c29cbd04de313843e76868e6e13408a94ed6b987245dc7c8506/openpyxl-3.1.5-py2.py3-none-any.whl",
    sha256: "5282c12b107bffeef825f4617dc029afaf41d0ea60823bbb665ef3079dc79de2",
  },
  {
    url: "https://files.pythonhosted.org/packages/c1/8b/5fe2cc11fee489817272089c4203e679c63b570a5aaeb18d852ae3cbba6a/et_xmlfile-2.0.0-py3-none-any.whl",
    sha256: "7a91720bc756843502c3b7504c77b8fe44217c85c537d85037f0f536151b2caa",
  },
  {
    url: "https://files.pythonhosted.org/packages/3f/4b/77e8ad4ac42c9d93600f40541a50e9feb3a61d2bbee2d76f659346072051/pypdf-6.21.4-py3-none-any.whl",
    sha256: "33e4fb41ca352810eb4e9838aa0d82d6888a5f8bf682f43e99cce5faa666255c",
  },
  {
    url: "https://files.pythonhosted.org/packages/67/48/816bd4aaae93dbf9e408c58598bc32f4a8c65f4b86ab560864cb3ee60adb/cairosvg-2.8.2-py3-none-any.whl",
    sha256: "eab46dad4674f33267a671dce39b64be245911c901c70d65d2b7b0821e852bf5",
  },
  {
    url: "https://files.pythonhosted.org/packages/93/d8/ba13451aa6b745c49536e87b6bf8f629b950e84bd0e8308f7dc6883b67e2/cairocffi-1.7.1-py3-none-any.whl",
    sha256: "9803a0e11f6c962f3b0ae2ec8ba6ae45e957a146a004697a1ac1bbf16b073b3f",
  },
  {
    url: "https://files.pythonhosted.org/packages/1f/74/cc4096ce66f5939042ae094e2e96f53426a979864aa1f96a621ad128be27/cffi-2.0.0-cp39-cp39-manylinux2014_x86_64.manylinux_2_17_x86_64.whl",
    sha256: "61d028e90346df14fedc3d1e5441df818d095f3b87d286825dfcbd6459b7ef63",
  },
  {
    url: "https://files.pythonhosted.org/packages/a0/e3/59cd50310fc9b59512193629e1984c1f95e5c8ae6e5d8c69532ccc65a7fe/pycparser-2.23-py3-none-any.whl",
    sha256: "e5c6e8d3fbad53479cab09ac03729e0a9faf2bee3db8208a550daf5af81a5934",
  },
  {
    url: "https://files.pythonhosted.org/packages/0f/e7/aa315e6a749d9b96c2504a1ba0ba031ba2d0517e972ce22682e3fccecb09/cssselect2-0.8.0-py3-none-any.whl",
    sha256: "46fc70ebc41ced7a32cd42d58b1884d72ade23d21e5a4eaaf022401c13f0e76e",
  },
  {
    url: "https://files.pythonhosted.org/packages/e6/34/ebdc18bae6aa14fbee1a08b63c015c72b64868ff7dae68808ab500c492e2/tinycss2-1.4.0-py3-none-any.whl",
    sha256: "3a49cf47b7675da0b15d0c6e1df8df4ebd96e9394bb905a5775adb0d884c5289",
  },
  {
    url: "https://files.pythonhosted.org/packages/f4/24/2a3e3df732393fed8b3ebf2ec078f05546de641fe1b667ee316ec1dcf3b7/webencodings-0.5.1-py2.py3-none-any.whl",
    sha256: "a0af1213f3c2226497a97e2b3aa01a7e4bee4f403f95be16fc9acd2947514a78",
  },
  {
    url: "https://files.pythonhosted.org/packages/07/6c/aa3f2f849e01cb6a001cd8554a88d4c77c5c1a31c95bdf1cf9301e6d9ef4/defusedxml-0.7.1-py2.py3-none-any.whl",
    sha256: "a352e7e428770286cc899e2542b6cdaedb2b4953ff269a210103ec58f6198a61",
  },
  {
    url: "https://files.pythonhosted.org/packages/73/b9/793686b2d54b531203c160ef12bec60228a0109c79bae6c1277961026770/pyyaml-6.0.3-cp39-cp39-manylinux2014_x86_64.manylinux_2_17_x86_64.manylinux_2_28_x86_64.whl",
    sha256: "0150219816b6a1fa26fb4699fb7daa9caf09eb1999f3b70fb6e786805e80375a",
  },
] as const;
/** The bundled driver's package root inside the staged tree. */
const PYTHON_PLAYWRIGHT_DRIVER_PACKAGE = "playwright/driver/package";
/** Download, checksum and unpack every wheel into a stage, assert the driver
 * pin, copy the
 * world-readable tree into place (finalizeImmutableRuntimeTrees makes it
 * root-owned) and register the `.pth`. */
export const SANDBOX_PYTHON_PACKAGES_INSTALL_COMMAND = `set -eu; stage=$(mktemp -d /tmp/somic-python-packages.XXXXXX); cleanup() { if [ -d "$stage" ]; then rm -r -- "$stage"; fi; }; trap cleanup EXIT; ${[
  ...SANDBOX_PYTHON_PLAYWRIGHT_WHEELS,
  ...SANDBOX_PYTHON_LIBRARY_WHEELS,
]
  .map(
    ({ url, sha256 }, index) =>
      `curl -fsSL ${url} -o "$stage/${index}.whl"; printf '${sha256}  %s\\n' "$stage/${index}.whl" | sha256sum -c -; unzip -q "$stage/${index}.whl" -d "$stage/site"`,
  )
  .join(
    "; ",
  )}; grep -qF '"version": "${SANDBOX_PLAYWRIGHT_VERSION}"' "$stage/site/${PYTHON_PLAYWRIGHT_DRIVER_PACKAGE}/package.json"; chmod -R u=rwX,go=rX "$stage/site"; sudo install -d -o root -g root -m 0755 ${SANDBOX_PYTHON_PACKAGES_DIR}; sudo cp -a "$stage/site/." ${SANDBOX_PYTHON_PACKAGES_DIR}/; site=$(python3 -c 'import sysconfig; print(sysconfig.get_paths()["platlib"])'); printf '%s\\n' ${SANDBOX_PYTHON_PACKAGES_DIR} | sudo tee "$site/somic-python-packages.pth" >/dev/null; cleanup; trap - EXIT`;
/** Build-time proof under a browser folder seeded like the agent's: the base
 * python3 imports the pinned Playwright from an unrelated cwd and drives the
 * baked Chromium. */
export const SANDBOX_PYTHON_PLAYWRIGHT_SMOKE_COMMAND = `set -eu; work=$(mktemp -d /tmp/somic-python-playwright-smoke.XXXXXX); trap 'rm -rf -- "$work"' EXIT; registry="$work/browsers"; mkdir -p "$registry/.links"; ${bakedPlaywrightRegistrySeedCommand('"$registry"', '"$work"')}; cd /tmp; PLAYWRIGHT_BROWSERS_PATH="$registry" python3 -c 'from importlib.metadata import version; assert version("playwright") == "${SANDBOX_PLAYWRIGHT_VERSION}", version("playwright"); from playwright.sync_api import sync_playwright; p = sync_playwright().start(); b = p.chromium.launch(args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"]); page = b.new_page(); page.set_content("<button onclick=\\"this.textContent=&apos;clicked&apos;\\">Go</button>"); page.click("button"); assert page.text_content("button") == "clicked"; png = page.screenshot(); b.close(); p.stop(); assert len(png) > 0; print("SNAPSHOT_PYTHON_PLAYWRIGHT_OK bytes=%d" % len(png))'`;
/**
 * Build-time proof for the library wheels, run as the build user from an
 * unrelated cwd after the install. Each probe loads the native code an agent
 * script reaches first (SciPy's bundled OpenBLAS through linalg, OpenCV's PNG
 * codec, CairoSVG's libcairo through cffi, PyYAML's libyaml) or does the
 * smallest real job (an .xlsx and a PDF written and read back) and prints the
 * version. SciPy warns, instead of failing, on a NumPy
 * outside its range, so that warning fails the build. The runtime capability
 * digest can only describe a module whose key exists here.
 */
export const SANDBOX_PYTHON_LIBRARY_SMOKE_PROBES = {
  scipy:
    'python3 -W error::UserWarning -c "import scipy; import scipy.linalg, scipy.ndimage, scipy.signal; assert abs(scipy.linalg.det([[2.0, 0.0], [0.0, 3.0]]) - 6.0) < 1e-9; print(scipy.__version__)"',
  cv2: "python3 -c \"import cv2; import numpy; ok, png = cv2.imencode('.png', numpy.zeros((8, 8, 3), numpy.uint8)); assert ok and len(png) > 0; print(cv2.__version__)\"",
  fonttools: 'python3 -c "import fontTools; import fontTools.ttLib, fontTools.subset; print(fontTools.__version__)"',
  openpyxl:
    "python3 -c \"import openpyxl; import io; out = io.BytesIO(); wb = openpyxl.Workbook(); wb.active.append(['ok', 1]); wb.save(out); out.seek(0); assert next(openpyxl.load_workbook(out).active.iter_rows(values_only=True)) == ('ok', 1); print(openpyxl.__version__)\"",
  pypdf:
    'python3 -c "import pypdf; import io; out = io.BytesIO(); w = pypdf.PdfWriter(); w.add_blank_page(width=72, height=72); w.write(out); out.seek(0); assert float(pypdf.PdfReader(out).pages[0].mediabox.width) == 72; print(pypdf.__version__)"',
  cairosvg:
    'python3 -c "import cairosvg; png = cairosvg.svg2png(bytestring=b\'<svg xmlns=\\"http://www.w3.org/2000/svg\\" width=\\"8\\" height=\\"8\\"><rect width=\\"8\\" height=\\"8\\"/></svg>\'); assert png.startswith(b\'\\x89PNG\'); print(cairosvg.__version__)" && python3 -m cairosvg --version',
  yaml: "python3 -c \"import yaml; assert yaml.safe_load('a: [1, 2]') == {'a': [1, 2]} and yaml.__with_libyaml__; print(yaml.__version__)\"",
} as const;
export const SANDBOX_PYTHON_LIBRARY_SMOKE_COMMAND = `set -eu; cd /tmp; ${Object.values(SANDBOX_PYTHON_LIBRARY_SMOKE_PROBES).join(" && ")}`;
/** Bundle filename per in-sandbox MCP server (built by snapshot-builder into SANDBOX_MCP_DIR). */
export const SANDBOX_MCP_BUNDLES: Record<
  | "browser"
  | "quality"
  | "imagegen"
  | "templates"
  | "project_files"
  | "site_management"
  | "project_files_attestor"
  | "video_studio"
  | "app_runtime"
  | "studio_plan"
  | "studio_docs"
  | "memory"
  | "transfer",
  string
> = {
  browser: "mcp-browser.js",
  quality: "mcp-quality.js",
  imagegen: "mcp-imagegen.js",
  // Thin client → host /proxy/templates-rag (DB + embedding key stay host-side).
  templates: "mcp-templates-rag-client.js",
  // Thin client → host /proxy/project-files (DB/storage/auth stay host-side).
  project_files: "mcp-project-files-client.js",
  // Thin client -> host /proxy/site-management (DB/task/project authority stay host-side).
  site_management: "mcp-site-management-client.js",
  // Host-invoked descriptor mutator. Tenant requests never choose its
  // arguments; the broker derives them from durable session/file state.
  project_files_attestor: "project-files-workspace-attestor.js",
  // Thin client → host /proxy/video-studio (DB/Redis/task scope stay host-side).
  video_studio: "mcp-video-studio-client.js",
  // In-sandbox shim: persistent App runtime is host/panel-managed, so this
  // returns a clear unsupported result instead of letting the agent use Bash.
  app_runtime: "mcp-app-runtime.js",
  studio_plan: "mcp-studio-plan.js",
  studio_docs: "mcp-studio-docs.js",
  memory: "mcp-memory.js",
  transfer: "mcp-transfer.js",
};

/**
 * Build-time image write smoke. Exercises the same helper path resolved by the
 * bundled imagegen MCP, asserts exact bytes, and removes its temporary tree.
 * ASCII-only (see §4 #25).
 */
export const SANDBOX_ANCHORED_IMAGE_WRITE_SMOKE_COMMAND = `set -eu; smoke_root=$(mktemp -d /tmp/somic-image-write-smoke.XXXXXX); cleanup() { if [ -d "$smoke_root" ]; then rm -r -- "$smoke_root"; fi; }; trap cleanup EXIT; python3 ${SANDBOX_ANCHORED_IMAGE_WRITER_PATH} prepare "$smoke_root" "snapshot/images"; printf 'START\nsnapshot-image-bytes' | python3 ${SANDBOX_ANCHORED_IMAGE_WRITER_PATH} write "$smoke_root" "snapshot/images" "smoke.bin"; test "$(cat "$smoke_root/snapshot/images/smoke.bin")" = "snapshot-image-bytes"; test "$(wc -c < "$smoke_root/snapshot/images/smoke.bin")" -eq 20; cleanup; test ! -e "$smoke_root"; trap - EXIT; echo "SNAPSHOT_IMAGE_WRITE_OK bytes=20"`;

/**
 * Amazon Linux 2023 packages the headless Chromium shell links against (it ships
 * no `chromium` package). Verified empirically: after installing these, playwright's
 * chromium-headless-shell launches and screenshots in a node24 microVM.
 */
export const SANDBOX_CHROMIUM_LIBS = [
  "nss",
  "nspr",
  "atk",
  "at-spi2-atk",
  "at-spi2-core",
  "cups-libs",
  "libdrm",
  "libxkbcommon",
  "libXcomposite",
  "libXdamage",
  "libXfixes",
  "libXrandr",
  "libXext",
  "libxcb",
  "mesa-libgbm",
  "alsa-lib",
  "pango",
  "cairo",
  "libxshmfence",
] as const;

// ─────────────── In-app user browser (headful Chrome + agent-browser) ───────────────
// The per-user in-app browser runs a headful Chrome for Testing under Xvfb on
// the project VM, driven by agent-browser over CDP. The host launches both by
// absolute path; neither is put on PATH or advertised in the capability digest.

/** Root-owned tree the host probes to decide the image supports the in-app browser. */
export const SANDBOX_BROWSER_ROOT = "/opt/awesomic-browser";

/**
 * AL2023 packages headful Chrome needs beyond SANDBOX_SYSTEM_PACKAGES and
 * SANDBOX_CHROMIUM_LIBS (which already carry unzip, nss, alsa-lib, libXcomposite,
 * libXdamage, libXrandr, libxkbcommon, at-spi2-atk, cups-libs and pango). The
 * full set was installed together and launched headful Chrome under Xvfb in a
 * real sandbox. util-linux carries `setpriv`, used to drop to the browser uid.
 */
export const SANDBOX_BROWSER_PACKAGES = [
  "xorg-x11-server-Xvfb",
  "dejavu-sans-fonts",
  "liberation-fonts",
  "google-noto-sans-fonts",
  "gtk3",
  "libgbm",
  "util-linux",
] as const;

export const SANDBOX_BROWSER_CHROME_VERSION = "156.0.8078.47";
export const SANDBOX_BROWSER_CHROME_ARCHIVE_URL = `https://storage.googleapis.com/chrome-for-testing-public/${SANDBOX_BROWSER_CHROME_VERSION}/linux64/chrome-linux64.zip`;
export const SANDBOX_BROWSER_CHROME_ARCHIVE_SHA256 = "e6c94490f0b6b337225aeb2d2a5034858516b7017356980ba94f5176d8774a50";
/** The archive's `chrome-linux64/` contents are flattened into this directory. */
export const SANDBOX_BROWSER_CHROME_DIR = `${SANDBOX_BROWSER_ROOT}/chrome`;
export const SANDBOX_BROWSER_CHROME_EXECUTABLE = `${SANDBOX_BROWSER_CHROME_DIR}/chrome`;

/** Download, checksum, unzip, flatten `chrome-linux64/` (chrome_sandbox and
 * chrome_crashpad_handler included) into a root-owned tree, clean up. */
export const SANDBOX_BROWSER_CHROME_INSTALL_COMMAND = `set -eu; tool_root=$(mktemp -d /tmp/somic-chrome.XXXXXX); cleanup() { if [ -d "$tool_root" ]; then rm -r -- "$tool_root"; fi; }; trap cleanup EXIT; archive="$tool_root/chrome-linux64.zip"; curl -fsSL ${SANDBOX_BROWSER_CHROME_ARCHIVE_URL} -o "$archive"; printf '${SANDBOX_BROWSER_CHROME_ARCHIVE_SHA256}  %s\\n' "$archive" | sha256sum -c -; unzip -q "$archive" -d "$tool_root/extract"; test -x "$tool_root/extract/chrome-linux64/chrome"; test -f "$tool_root/extract/chrome-linux64/chrome_sandbox"; sudo install -d -o root -g root -m 0755 ${SANDBOX_BROWSER_ROOT} ${SANDBOX_BROWSER_CHROME_DIR}; sudo cp -a "$tool_root/extract/chrome-linux64/." ${SANDBOX_BROWSER_CHROME_DIR}/; sudo chown -R root:root ${SANDBOX_BROWSER_CHROME_DIR}; sudo chmod -R go-w ${SANDBOX_BROWSER_CHROME_DIR}; cleanup; trap - EXIT`;

/**
 * agent-browser (npm). Its tarball already ships every platform binary and has
 * no dependencies; on Linux its postinstall only chmods the bundled binary (it
 * downloads from GitHub only when the binary is missing). So the pinned registry
 * tarball is checksummed and unpacked into a fixed prefix and that chmod is done
 * here, instead of running an unpinned lifecycle script.
 */
export const SANDBOX_AGENT_BROWSER_VERSION = "0.39.2";
export const SANDBOX_AGENT_BROWSER_TARBALL_URL = `https://registry.npmjs.org/agent-browser/-/agent-browser-${SANDBOX_AGENT_BROWSER_VERSION}.tgz`;
export const SANDBOX_AGENT_BROWSER_TARBALL_SHA256 = "e746426d88300f33f94ec47d24dcee5d8fff3f7c767819f75801aee8f0eb10f3";
export const SANDBOX_AGENT_BROWSER_DIR = `${SANDBOX_BROWSER_ROOT}/agent-browser`;
/** glibc x64 native binary (AL2023 is glibc, so this is what the postinstall selects). */
export const SANDBOX_AGENT_BROWSER_EXECUTABLE = `${SANDBOX_AGENT_BROWSER_DIR}/bin/agent-browser-linux-x64`;

export const SANDBOX_AGENT_BROWSER_INSTALL_COMMAND = `set -eu; tool_root=$(mktemp -d /tmp/somic-agent-browser.XXXXXX); cleanup() { if [ -d "$tool_root" ]; then rm -r -- "$tool_root"; fi; }; trap cleanup EXIT; archive="$tool_root/agent-browser.tgz"; curl -fsSL ${SANDBOX_AGENT_BROWSER_TARBALL_URL} -o "$archive"; printf '${SANDBOX_AGENT_BROWSER_TARBALL_SHA256}  %s\\n' "$archive" | sha256sum -c -; mkdir "$tool_root/extract"; tar -xzf "$archive" --strip-components=1 -C "$tool_root/extract" --no-same-owner; test -f "$tool_root/extract/bin/agent-browser-linux-x64"; sudo install -d -o root -g root -m 0755 ${SANDBOX_BROWSER_ROOT} ${SANDBOX_AGENT_BROWSER_DIR}; sudo cp -a "$tool_root/extract/." ${SANDBOX_AGENT_BROWSER_DIR}/; sudo chown -R root:root ${SANDBOX_AGENT_BROWSER_DIR}; sudo chmod -R go-w ${SANDBOX_AGENT_BROWSER_DIR}; sudo chmod 0755 ${SANDBOX_AGENT_BROWSER_EXECUTABLE}; cleanup; trap - EXIT`;

/** Build-time proof, run as the non-root build user: both binaries load (Chrome's
 * shared libs resolve; `--version` needs no display) and report the pins. */
export const SANDBOX_BROWSER_SMOKE_COMMAND = `set -eu; test "$(id -u)" != 0; test -z "$(ldd ${SANDBOX_BROWSER_CHROME_EXECUTABLE} | grep -F 'not found' || true)"; ${SANDBOX_BROWSER_CHROME_EXECUTABLE} --version | grep -qF '${SANDBOX_BROWSER_CHROME_VERSION}'; ${SANDBOX_AGENT_BROWSER_EXECUTABLE} --version | grep -qxF 'agent-browser ${SANDBOX_AGENT_BROWSER_VERSION}'; command -v Xvfb >/dev/null; command -v setpriv >/dev/null; echo "SNAPSHOT_BROWSER_OK chrome=${SANDBOX_BROWSER_CHROME_VERSION} agent-browser=${SANDBOX_AGENT_BROWSER_VERSION}"`;

// ─────────────── Remotion Video Studio pre-bake ───────────────
// Sandbox runtime egress allows ONLY the host proxy, so the full Remotion
// toolchain (project template + node_modules + Chrome Headless Shell) is baked
// at snapshot build time (the build phase has real egress). The render wrapper
// (src/agent/capabilities/skills/remotion-video/render-video.ts) reuses the
// baked node_modules and points Remotion at the baked browser via
// REMOTION_BROWSER_EXECUTABLE.

/** Where the Remotion project template (with installed node_modules) is baked. */
export const SANDBOX_REMOTION_TEMPLATE_DIR = "/opt/somic-remotion/template";

/** Chrome Headless Shell baked by `bunx remotionb browser ensure` run with the
 *  template as cwd. Path derivation (verified against the published
 *  @remotion/renderer 4.0.484 BrowserFetcher/get-download-destination sources):
 *  the download cache walks up from cwd to the nearest package.json and lands
 *  in `<project>/node_modules/.remotion`; headless-shell downloads go to
 *  `chrome-headless-shell/<platform>/chrome-headless-shell-<platform>/`; on
 *  Amazon Linux 2023 x64 (the node24 microVM) the platform is `linux64` and
 *  the binary is named `headless_shell` (special AL2023 build fetched from
 *  remotion.media). The snapshot builder asserts this exact path is executable
 *  at build time, so a Remotion path-layout change fails the BUILD, never a
 *  user render. */
export const SANDBOX_REMOTION_CHROME_EXECUTABLE = `${SANDBOX_REMOTION_TEMPLATE_DIR}/node_modules/.remotion/chrome-headless-shell/linux64/chrome-headless-shell-linux64/headless_shell`;

/** AL2023 dnf package for color emoji glyphs in rendered videos (the Debian
 *  equivalent is fonts-noto-color-emoji). Chromium shared libs are already
 *  covered by SANDBOX_CHROMIUM_LIBS; the build-time smoke render below is the
 *  lib-delta check for the Remotion headless shell. */
export const SANDBOX_REMOTION_FONT_PACKAGES = ["google-noto-emoji-color-fonts"] as const;

/** Installs the pinned template dependencies (remotion/@remotion/cli/react @
 *  versions pinned in the template's package.json). ASCII-only (see §4 #25). */
export const SANDBOX_REMOTION_INSTALL_COMMAND = `cd ${SANDBOX_REMOTION_TEMPLATE_DIR} && bun install`;

/** Downloads the Chrome Headless Shell INTO the baked template tree (cwd pins
 *  the cache dir, see SANDBOX_REMOTION_CHROME_EXECUTABLE) and asserts the
 *  pinned executable path exists. ASCII-only (see §4 #25). */
export const SANDBOX_REMOTION_BROWSER_ENSURE_COMMAND = `cd ${SANDBOX_REMOTION_TEMPLATE_DIR} && bunx remotionb browser ensure && test -x ${SANDBOX_REMOTION_CHROME_EXECUTABLE}`;

/** Build-time smoke render: 30 frames at 640x360 of the template's Demo
 *  composition with the same guards render-video.ts uses on Vercel
 *  (--concurrency=1 --gl=swangle). Asserts a non-empty mp4, prints a marker,
 *  then deletes the artifact so it never ships in the snapshot. ASCII-only
 *  (see §4 #25). */
export const SANDBOX_REMOTION_SMOKE_RENDER_COMMAND = `cd ${SANDBOX_REMOTION_TEMPLATE_DIR} && bunx remotionb render src/Root.tsx Demo /tmp/somic-remotion-smoke.mp4 --frames=0-29 --width=640 --height=360 --concurrency=1 --gl=swangle --browser-executable=${SANDBOX_REMOTION_CHROME_EXECUTABLE} --overwrite && test -s /tmp/somic-remotion-smoke.mp4 && echo "SNAPSHOT_REMOTION_OK bytes=$(wc -c < /tmp/somic-remotion-smoke.mp4)" && rm /tmp/somic-remotion-smoke.mp4`;

/** Every baked runtime tree that chat users read and run but must never change
 * or swap. The image finalizer normalizes and verifies these, and the tenant
 * readiness probe verifies the same list before a chat uses the VM. */
export const SANDBOX_IMMUTABLE_RUNTIME_ROOTS = [
  "/opt/awesomic",
  SANDBOX_MCP_DIR,
  SANDBOX_PW_BROWSERS_PATH,
  SANDBOX_PYTHON_PACKAGES_DIR,
  "/opt/somic-remotion",
  "/node_modules",
  SANDBOX_BROWSER_ROOT,
] as const;

/** Owner every immutable runtime entry must have in the image (root:root). */
export const SANDBOX_IMMUTABLE_RUNTIME_OWNER = { uid: 0, gid: 0 } as const;

function immutableRootsArray(roots: readonly string[]): string {
  for (const root of roots) {
    if (!/^\/[A-Za-z0-9._/-]+$/.test(root)) throw new Error(`unsafe immutable runtime root: ${root}`);
  }
  return `roots=(${roots.map((root) => `'${root}'`).join(" ")})`;
}

/** Build step (run as root): give every baked entry to `owner`, make
 * directories traversable and files readable by every user, and drop
 * group/other write. Upstream archives ship directories such as Chromium's
 * `locales` as 0700, which chat users then hit as "Permission denied".
 * Symlinks are never followed. ASCII-only. */
export function immutableRuntimeTreeNormalizeScript(
  roots: readonly string[],
  owner: { readonly uid: number; readonly gid: number },
): string {
  assertNumericOwner(owner);
  return [
    "set -euo pipefail",
    immutableRootsArray(roots),
    'for root in "${roots[@]}"; do',
    '  { test -d "$root" && test ! -L "$root"; } || { printf "immutable runtime root is not a real directory: %s\\n" "$root" >&2; exit 1; }',
    `  find -P "$root" -xdev -exec chown -h ${owner.uid}:${owner.gid} {} + || exit 1`,
    '  find -P "$root" -xdev ! -type l -exec chmod a+rX,go-w {} + || exit 1',
    "done",
  ].join("\n");
}

function assertNumericOwner(owner: { readonly uid: number; readonly gid: number }): void {
  if (!Number.isInteger(owner.uid) || !Number.isInteger(owner.gid) || owner.uid < 0 || owner.gid < 0) {
    throw new Error("immutable runtime owner must be numeric");
  }
}

/**
 * Fail-closed check of the immutable runtime trees, valid as root (image
 * finalizer) and as the unprivileged tenant (readiness probe). It refuses, and
 * names the offending path on stderr, when an entry is not owned by `owner`, is
 * group/other-writable, is a directory not traversable by every user, is a file
 * not readable by every user, cannot be walked, or is a symlink whose first hop
 * or resolved target is outside the roots, or whose target is missing or not
 * owned/write-protected. Every
 * check exits explicitly, so it holds inside an `&&` list or subshell, where
 * bash ignores `set -e`. ASCII-only.
 */
export function immutableRuntimeTreeVerifyScript(
  roots: readonly string[],
  owner: { readonly uid: number; readonly gid: number },
): string {
  assertNumericOwner(owner);
  return [
    `refuse() { printf "immutable runtime tree refused: %s: %s\\n" "$1" "$2" >&2; exit 1; }`,
    immutableRootsArray(roots),
    'in_roots() { local r; for r in "${roots[@]}"; do case "$1" in "$r" | "$r"/*) return 0 ;; esac; done; return 1; }',
    'for root in "${roots[@]}"; do',
    '  { test -d "$root" && test ! -L "$root"; } || refuse "root is not a real directory" "$root"',
    `  bad="$(find -P "$root" -xdev \\( ! -uid ${owner.uid} -o ! -gid ${owner.gid} -o \\( ! -type l -perm /022 \\) -o \\( -type d ! -perm -0555 \\) -o \\( -type f ! -perm -0444 \\) \\) -print -quit)" || refuse "cannot walk every entry (find error above)" "$root"`,
    '  test -z "$bad" || refuse "entry is not root-owned, is group/other-writable, or is not readable by every user" "$bad"',
    "  while IFS= read -r -d '' link; do",
    // The first hop is checked lexically, so a chain cannot pass through a
    // writable place outside the roots; every in-root hop is itself a checked link.
    // `..` is admitted only as leading components of relative link text: there it
    // climbs from the link's own physically walked directory, so the lexical
    // result is exact. After any other component it could climb out of a link.
    '    hop="$(readlink -- "$link")" || refuse "cannot read symlink" "$link"',
    '    rest="$hop"; case "$rest" in /*) ;; *) while case "$rest" in .. | ../*) true ;; *) false ;; esac; do if test "$rest" = ..; then rest=""; else rest="${rest#../}"; fi; done ;; esac',
    '    case "/$rest/" in */../*) refuse "symlink text climbs after a path component" "$link -> $hop" ;; esac',
    '    case "$hop" in /*) ;; *) hop="$(dirname -- "$link")/$hop" ;; esac',
    '    hop="$(realpath -m -s -- "$hop")" || refuse "cannot normalize symlink" "$link"',
    '    in_roots "$hop" || refuse "symlink points outside the immutable roots" "$link -> $hop"',
    '    target="$(readlink -f -- "$link")" && test -e "$target" || refuse "symlink target is missing" "$link"',
    '    in_roots "$target" || refuse "symlink resolves outside the immutable roots" "$link -> $target"',
    '    meta="$(stat -c "%u:%g %a" -- "$target")" || refuse "cannot stat symlink target" "$link -> $target"',
    `    test "\${meta% *}" = "${owner.uid}:${owner.gid}" && test "$((8#\${meta#* } & 022))" = 0 || refuse "symlink target is not root-owned and write-protected" "$link -> $target"`,
    '  done < <(find -P "$root" -xdev -type l -print0)',
    '  wait "$!" || refuse "cannot list every symlink (find error above)" "$root"',
    "done",
  ].join("\n");
}

export const SANDBOX_IMMUTABLE_RUNTIME_NORMALIZE_COMMAND = immutableRuntimeTreeNormalizeScript(
  SANDBOX_IMMUTABLE_RUNTIME_ROOTS,
  SANDBOX_IMMUTABLE_RUNTIME_OWNER,
);

export const SANDBOX_IMMUTABLE_RUNTIME_VERIFY_COMMAND = immutableRuntimeTreeVerifyScript(
  SANDBOX_IMMUTABLE_RUNTIME_ROOTS,
  SANDBOX_IMMUTABLE_RUNTIME_OWNER,
);
