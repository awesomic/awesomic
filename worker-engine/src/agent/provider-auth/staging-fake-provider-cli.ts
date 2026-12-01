#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, opendir, readFile, rename, rm, rmdir, truncate, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

const argvText = process.argv.slice(2).join(" ");
const legacyModes = [
  "auth_error",
  "rate_limit",
  "timeout",
  "cancel",
  "crash",
  "malformed_refresh",
  "concurrent_refresh",
] as const;
const mode =
  process.env.SOMIC_SCRIPTED_TURN_MODE ??
  process.env.SOMIC_FAKE_PROVIDER_MODE ??
  legacyModes.find((candidate) => argvText.includes(candidate)) ??
  "success";
const provider = process.env.SOMIC_FAKE_PROVIDER ?? (process.env.CODEX_HOME ? "codex" : "claude");
const metadataPath =
  process.env.SOMIC_FAKE_METADATA_PATH ??
  argvText.match(/metadata_path=([^\s]+)/)?.[1] ??
  join(process.cwd(), "safe-metadata.json");
const scriptedContractPath = process.env.SOMIC_SCRIPTED_TURN_CONTRACT_PATH;
const scriptedConsumptionPath = process.env.SOMIC_SCRIPTED_TURN_CONSUMPTION_PATH;
const scripted = scriptedContractPath !== undefined;
const scriptedArtifactPath = process.env.SOMIC_SCRIPTED_TURN_ARTIFACT_PATH ?? "scripted.txt";
const scriptedHoldMs = Number(process.env.SOMIC_SCRIPTED_TURN_HOLD_MS ?? "0");
const scriptedFixture = process.env.SOMIC_SCRIPTED_TURN_FIXTURE ?? "none";

interface FixtureConstructionReceipt {
  source: "scripted_fixture_scan_v1";
  fixture: string;
  bridgeVisiblePathCount: number;
  bridgeVisibleBytes: number;
  allPathsSafe: true;
}

let fixtureConstructionReceipt: FixtureConstructionReceipt | null = null;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function exit(code: number): never {
  process.exit(code);
  throw new Error("unreachable");
}

if (!Number.isInteger(scriptedHoldMs) || scriptedHoldMs < 0 || scriptedHoldMs > 5_000) exit(50);

function pathInsideCwd(path: string): string {
  const cwd = resolve(process.cwd());
  const resolved = resolve(path);
  const rel = relative(cwd, resolved);
  if (rel === "" || rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) exit(47);
  return resolved;
}

async function readScriptedCredential(): Promise<string | null> {
  if (provider === "claude") {
    const tokenFile = process.env.SOMIC_CLAUDE_CODE_OAUTH_TOKEN_FILE;
    return tokenFile ? await readFile(tokenFile, "utf8") : null;
  }
  if (provider === "codex") {
    const home = process.env.CODEX_HOME;
    if (!home) return null;
    const auth = JSON.parse(await readFile(join(home, "auth.json"), "utf8")) as { tokens?: { access_token?: unknown } };
    return typeof auth.tokens?.access_token === "string" ? auth.tokens.access_token : null;
  }
  return null;
}

async function requireCredential(): Promise<void> {
  if (scriptedContractPath) {
    const expectedContractHash = process.env.SOMIC_SCRIPTED_TURN_CONTRACT_SHA256;
    const expectedScriptHash = process.env.SOMIC_SCRIPTED_TURN_SCRIPT_SHA256;
    if (!expectedContractHash || !expectedScriptHash || !scriptedConsumptionPath) exit(45);
    const consumptionPath = pathInsideCwd(scriptedConsumptionPath);
    await writeFile(consumptionPath, expectedContractHash, { mode: 0o600, flag: "wx" }).catch(() => exit(46));
    const [scriptHash, contractHash] = await Promise.all([
      readFile(import.meta.path, "utf8").then(digest),
      readFile(scriptedContractPath, "utf8").then(digest),
    ]);
    if (scriptHash !== expectedScriptHash || contractHash !== expectedContractHash) exit(46);
    const expectedCredentialHash = process.env.SOMIC_SCRIPTED_TURN_CREDENTIAL_SHA256;
    if (!expectedCredentialHash) return;
    const credential = await readScriptedCredential().catch(() => null);
    if (!credential || digest(credential) !== expectedCredentialHash) exit(44);
    return;
  }
  let credential: string | undefined;
  if (provider === "claude") credential = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  else {
    const home = process.env.CODEX_HOME;
    if (!home) exit(42);
    const auth = JSON.parse(await readFile(join(home, "auth.json"), "utf8")) as { tokens?: { access_token?: string } };
    credential = auth.tokens?.access_token;
  }
  if (!credential) exit(43);
  const expectedHash = process.env.SOMIC_FAKE_EXPECTED_SHA256 ?? argvText.match(/expected_sha256=([0-9a-f]{64})/)?.[1];
  if (!expectedHash || digest(credential) !== expectedHash) exit(44);
}

async function writeLegacyMetadata(): Promise<void> {
  if (scripted || !metadataPath) return;
  await writeFile(metadataPath, JSON.stringify({ provider, mode, credential_present: true }), "utf8");
}

async function performScriptedFilesystemResult(): Promise<void> {
  const artifactMatch = /^scripted-([a-f0-9-]{36})\.txt$/.exec(scriptedArtifactPath);
  if (!artifactMatch) exit(49);
  const tempRoot = pathInsideCwd(join(process.cwd(), ".scripted-turn"));
  const tempDir = pathInsideCwd(join(tempRoot, artifactMatch[1] as string));
  const source = pathInsideCwd(join(tempDir, "source.txt"));
  const copied = pathInsideCwd(join(tempDir, "copied.txt"));
  const result = pathInsideCwd(join(process.cwd(), scriptedArtifactPath));
  await mkdir(tempDir, { recursive: true, mode: 0o700 });
  await writeFile(source, "scripted provider result\n", { mode: 0o600, flag: "wx" });
  await copyFile(source, copied);
  await rename(copied, result);
  await rm(source, { force: false });
  await rmdir(tempDir);
  await rmdir(tempRoot).catch(() => undefined);
}

// Bytes carry the historical >300MB proof size, not file count. The raised
// 100,000-file / 1 GiB defaults carry these 8,000 files in one content round;
// `__tests__/s1-fixture-shape.test.ts` guards that fit and the proof floor.
const S1_TRANSIENT_FILE_COUNT = 7_997;
const S1_TRANSIENT_FILE_BYTES = 40_960;
const S1_TRANSIENT_NOTICE_FILE_COUNT = 100_001;
// One sparse file past MAX_BRIDGE_FILE_BYTES (512 MiB) makes the pull structural
// without allocating cap-scale memory in the scripted provider process.
const S1_STRUCTURAL_OVERSIZED_BYTES = 520 * 1024 * 1024;
function isSafeBridgeVisibleRelativePath(path: string): boolean {
  return (
    path.length > 0 &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    path
      .split("/")
      .every((segment) => segment.length > 0 && segment !== "." && segment !== ".." && !segment.startsWith("."))
  );
}

async function measureBridgeVisibleFixture(): Promise<FixtureConstructionReceipt> {
  const root = resolve(process.cwd());
  let bridgeVisiblePathCount = 0;
  let bridgeVisibleBytes = 0;
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop();
    if (!directory) break;
    const entries = await opendir(directory);
    for await (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const absolute = join(directory, entry.name);
      const relativePath = relative(root, absolute).split("\\").join("/");
      if (!isSafeBridgeVisibleRelativePath(relativePath)) exit(52);
      const metadata = await lstat(absolute);
      if (metadata.isSymbolicLink()) exit(52);
      if (metadata.isDirectory()) pending.push(absolute);
      else if (metadata.isFile()) {
        bridgeVisiblePathCount += 1;
        bridgeVisibleBytes += metadata.size;
      }
    }
  }
  return {
    source: "scripted_fixture_scan_v1",
    fixture: scriptedFixture,
    bridgeVisiblePathCount,
    bridgeVisibleBytes,
    allPathsSafe: true,
  };
}

/** Test-project-only large workspace fixture selected by server-owned worker configuration. */
async function performScriptedFixture(): Promise<void> {
  if (scriptedFixture === "none") return performScriptedFilesystemResult();
  if (
    scriptedFixture !== "s1_large_transient" &&
    scriptedFixture !== "s1_large_transient_notice" &&
    scriptedFixture !== "s1_large_structural"
  )
    exit(51);

  await writeFile(
    join(process.cwd(), "index.html"),
    "<!doctype html><html><body><h1>S1 large proof current build</h1></body></html>\n",
    "utf8",
  );
  if (scriptedFixture === "s1_large_structural") {
    // Deliberately additive. Clearing public/ here removed the previous
    // dispatches' tree, and because the oversized shape keeps the manifest
    // complete the bridge then legitimately mirrored ~5k deletions — real
    // product behaviour, but it buries the one thing this row exists to show.
    // Leave the large project standing and add only the oversized file.
    await writeFile(join(process.cwd(), "renamed.txt"), "rename destination\n", "utf8");
    // decision #25 allows either structural shape: past the scan ceiling, or an
    // oversized (>512 MiB) file. This uses the oversized shape. The 200,001-entry
    // shape kept 200k files alive in the sandbox through turn teardown, where
    // provider-auth cleanup issues bounded `rm -rf`/`test` commands against the
    // sandbox; on a workspace that size those calls fail the instant compute is
    // billed and the turn fails before the sandbox can be returned
    // before the pull ever runs (reproduced in two runs). That
    // defect is pre-existing — every module on that path is byte-identical to
    // origin/main — so the row proves the same structural notice with one file
    // instead of paying 200k of them to reach it.
    const structuralRoot = join(process.cwd(), "public", "structural-oversized");
    await mkdir(structuralRoot, { recursive: true });
    const oversizedPath = join(structuralRoot, "oversized.bin");
    await writeFile(oversizedPath, "");
    await truncate(oversizedPath, S1_STRUCTURAL_OVERSIZED_BYTES);
    fixtureConstructionReceipt = await measureBridgeVisibleFixture();
    return;
  }

  if (scriptedFixture === "s1_large_transient_notice") {
    const transientRoot = join(process.cwd(), "public", "transient-round-cap");
    await rm(transientRoot, { recursive: true, force: true });
    await mkdir(transientRoot, { recursive: true });
    for (let index = 0; index < S1_TRANSIENT_NOTICE_FILE_COUNT; index += 1) {
      await writeFile(join(transientRoot, `${String(index).padStart(5, "0")}.txt`), "t");
    }
    fixtureConstructionReceipt = await measureBridgeVisibleFixture();
    return;
  }

  let isWarmTurn = false;
  try {
    isWarmTurn = (await readFile(join(process.cwd(), "rename-me.txt"), "utf8")) === "rename source\n";
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
  }
  if (isWarmTurn) {
    await rename(join(process.cwd(), "rename-me.txt"), join(process.cwd(), "renamed.txt"));
    await rm(join(process.cwd(), "delete-me.txt"), { force: false });
    fixtureConstructionReceipt = await measureBridgeVisibleFixture();
    return;
  }

  await mkdir(join(process.cwd(), "public", "build-output"), { recursive: true });
  await writeFile(join(process.cwd(), "rename-me.txt"), "rename source\n", "utf8");
  await writeFile(join(process.cwd(), "delete-me.txt"), "delete source\n", "utf8");
  const bytes = Buffer.alloc(S1_TRANSIENT_FILE_BYTES, 0x73);
  for (let index = 0; index < S1_TRANSIENT_FILE_COUNT; index += 1) {
    await writeFile(join(process.cwd(), "public", "build-output", `${String(index).padStart(5, "0")}.bin`), bytes);
  }
  fixtureConstructionReceipt = await measureBridgeVisibleFixture();
}

function claudeEvents(includeTerminal: boolean): object[] {
  return [
    { type: "system", subtype: "init", session_id: "fake-claude-session" },
    { type: "assistant", message: { content: [{ type: "text", text: "synthetic provider success" }] } },
    ...(fixtureConstructionReceipt
      ? [
          {
            type: "assistant",
            message: {
              content: [
                {
                  type: "text",
                  text: `S1_FIXTURE_CONSTRUCTION_RECEIPT ${JSON.stringify(fixtureConstructionReceipt)}`,
                },
              ],
            },
          },
        ]
      : []),
    {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "scripted-write-1", name: "Write", input: { file_path: scriptedArtifactPath } },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "scripted-write-1", content: `created ${scriptedArtifactPath}` }],
      },
    },
    ...(includeTerminal ? [{ type: "result", subtype: "success", result: "synthetic provider success" }] : []),
  ];
}

function codexEvents(includeTerminal: boolean): object[] {
  return [
    { type: "thread.started", thread_id: "fake-codex-thread" },
    {
      type: "item.started",
      item: { id: "scripted-write-1", type: "command_execution", command: `create ${scriptedArtifactPath}` },
    },
    {
      type: "item.completed",
      item: {
        id: "scripted-write-1",
        type: "command_execution",
        command: `create ${scriptedArtifactPath}`,
        aggregated_output: `created ${scriptedArtifactPath}`,
        status: "completed",
      },
    },
    { type: "item.completed", item: { type: "agent_message", text: "synthetic provider success" } },
    ...(includeTerminal
      ? [{ type: "turn.completed", usage: { input_tokens: 3, cached_input_tokens: 0, output_tokens: 2 } }]
      : []),
  ];
}

function openCodeEvents(includeTerminal: boolean): object[] {
  return [
    { type: "part", sessionID: "fake-opencode-session", part: { type: "text", text: "synthetic provider success" } },
    {
      type: "tool",
      sessionID: "fake-opencode-session",
      part: {
        type: "tool",
        tool: "write",
        callID: "scripted-write-1",
        state: { status: "running", input: { path: scriptedArtifactPath } },
      },
    },
    {
      type: "tool",
      sessionID: "fake-opencode-session",
      part: {
        type: "tool",
        tool: "write",
        callID: "scripted-write-1",
        state: {
          status: "completed",
          input: { path: scriptedArtifactPath },
          output: `created ${scriptedArtifactPath}`,
        },
      },
    },
    ...(includeTerminal
      ? [{ type: "turn.completed", sessionID: "fake-opencode-session", usage: { input_tokens: 3, output_tokens: 2 } }]
      : []),
  ];
}

function providerEvents(includeTerminal: boolean): object[] {
  if (provider === "claude") return claudeEvents(includeTerminal);
  if (provider === "opencode") return openCodeEvents(includeTerminal);
  return codexEvents(includeTerminal);
}

function emit(events: readonly object[]): void {
  for (const event of events) console.log(JSON.stringify(event));
}

await requireCredential();
// Keep a personal fake credential materialized long enough for the runner's
// concurrent jobs to deterministically exercise the real account fence.
if (scriptedHoldMs > 0) await Bun.sleep(scriptedHoldMs);
await writeLegacyMetadata();

if (mode === "zero_events") exit(1);
if (!scripted && mode === "auth_error") {
  process.stderr.write("401 Unauthorized invalid_grant\n");
  exit(1);
}
if (!scripted && mode === "rate_limit") {
  process.stderr.write("429 Too Many Requests provider quota exceeded\n");
  exit(1);
}
if (mode === "expired_auth" || mode === "auth_error") {
  if (provider === "claude")
    emit([{ type: "result", subtype: "error_during_execution", errors: ["401 expired authentication"] }]);
  else if (provider === "opencode") emit([{ type: "error", error: { message: "401 expired authentication" } }]);
  else emit([{ type: "turn.failed", error: { message: "401 expired authentication" } }]);
  exit(1);
}
if (mode === "quota" || mode === "rate_limit") {
  if (provider === "claude")
    emit([{ type: "result", subtype: "error_during_execution", errors: ["429 provider quota exceeded"] }]);
  else if (provider === "opencode") emit([{ type: "error", error: { message: "429 provider quota exceeded" } }]);
  else emit([{ type: "turn.failed", error: { message: "429 provider quota exceeded" } }]);
  exit(1);
}
if (mode === "mid_turn_crash") {
  const count = Number(process.env.SOMIC_SCRIPTED_TURN_CRASH_AFTER_EVENTS ?? "2");
  if (!Number.isInteger(count) || count < 1 || count > 3) exit(48);
  emit(providerEvents(false).slice(0, count));
  process.stderr.write("synthetic provider process crash\n");
  exit(70);
}
if (mode === "timeout" || mode === "cancel") {
  await Bun.sleep(60_000);
  exit(124);
}
if (mode === "crash") {
  process.stderr.write("synthetic provider process crash\n");
  exit(70);
}
if (!scripted && provider === "codex" && mode === "malformed_refresh") {
  const codexHome = process.env.CODEX_HOME;
  if (!codexHome) exit(42);
  await writeFile(join(codexHome, "auth.json"), "{malformed", "utf8");
}
if (!scripted && provider === "codex" && mode === "concurrent_refresh") {
  const codexHome = process.env.CODEX_HOME;
  if (!codexHome) exit(42);
  const path = join(codexHome, "auth.json");
  const auth = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  await writeFile(
    path,
    JSON.stringify({
      ...auth,
      last_refresh:
        process.env.SOMIC_FAKE_REFRESH_VERSION ??
        argvText.match(/20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z/)?.[0] ??
        "2026-07-27T00:00:01Z",
    }),
    "utf8",
  );
}
if (scripted) await performScriptedFixture();
emit(providerEvents(true));
