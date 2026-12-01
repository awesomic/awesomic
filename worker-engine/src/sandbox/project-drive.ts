// biome-ignore-all lint/suspicious/noTemplateCurlyInString: These constants contain Bash parameter expansions.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, openSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, posix, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { APIError, Drive, Sandbox } from "@vercel/sandbox";
import { createLogger } from "@/shared/logger.ts";
import { DIRECTORY_OPEN_FLAGS, readFileAtBoundedResult, unlinkFileAt, writeFileAt } from "../agent/directory-fd.ts";
import { isLegacyProviderStatePath } from "../agent/providers/provider-state-paths.ts";
import { PROJECT_DRIVE_RECORD_STORE_DIRECTORY } from "../agent/workspace-platform-files.ts";
import type { SandboxHandle } from "./backend.ts";
import { MAX_BRIDGE_FILE_BYTES, PULL_ENUMERATION_TIMEOUT_MS } from "./bridge-limits.ts";
import { taskIdFromChatSandboxName } from "./chat-sandbox-name.ts";
import { legacyProjectVmDriveName, projectVmDriveName } from "./project-vm-drive.ts";
import { projectIdFromProjectVmName } from "./project-vm-name.ts";
import { isWorkspacePullPathAllowed } from "./workspace-bridge-path-policy.ts";
import {
  MAX_WORKSPACE_PULL_MANIFEST_BYTES,
  MAX_WORKSPACE_PULL_MANIFEST_ENTRIES,
} from "./workspace-pull-archive-script.ts";

const log = createLogger("project-drive");
export const PROJECT_DRIVE_RECORD_VERSION = 3;
// Host-only records live beside the project and task folders, never inside one,
// so no project listing, sync or bridge can see them.
export { PROJECT_DRIVE_RECORD_STORE_DIRECTORY } from "../agent/workspace-platform-files.ts";
export const PROJECT_DRIVE_SKIP_REASON = "drive_match" as const;

/**
 * A project path the Drive cache may hold. Legacy task-mode provider state
 * (`.somic-provider-state`) carries provider login files, and credentials never
 * rest in Drive; a record naming one is rejected, so the next refresh resets.
 */
export function isProjectDriveCachePath(path: string): boolean {
  return isWorkspacePullPathAllowed(path) && !isLegacyProviderStatePath(path);
}
// Vercel bills Drive storage on the bytes actually stored, not on this size, so
// the cap only bounds a runaway project. It is not tied to the 1 GiB per-transfer
// bridge limit: a multi-gigabyte project must still fit its cache (a sandbox's
// local disk is 64 GB, which bounds the working copy the cache mirrors).
export const PROJECT_DRIVE_MAX_SIZE_BYTES = 32 * 1024 * 1024 * 1024;
export const PROJECT_DRIVE_CACHE_PARENT = "/vercel/sandbox/.somic-cache";
export const PROJECT_DRIVE_DELETE_RETRY_ATTEMPTS = 12;
export const PROJECT_DRIVE_DELETE_RETRY_DELAY_MS = 1_000;
const PROJECT_DRIVE_LIST_CHUNK_BYTES = 512 * 1024;
const PROJECT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256 = /^[a-f0-9]{64}$/;

export interface ProjectDriveRecord {
  version: typeof PROJECT_DRIVE_RECORD_VERSION;
  driveName: string;
  files: Record<string, string>;
}

export interface MountedProjectDrive {
  name: string;
  cacheRoot: string;
  mode: ProjectDriveMode;
}

export type ProjectDriveMode = "read-write" | "snapshot";
export type ProjectDriveMount = Drive | ReturnType<Drive["snapshot"]>;

export function deriveProjectDriveName(projectId: string | null | undefined): string | null {
  return typeof projectId === "string" && PROJECT_UUID.test(projectId) ? `proj-${projectId}` : null;
}

export function projectDriveCacheRoot(projectId: string): string {
  if (!deriveProjectDriveName(projectId)) throw new Error("Invalid project drive workspace identity");
  return posix.join(PROJECT_DRIVE_CACHE_PARENT, projectId);
}

export function mountedProjectDrive(sandbox: Pick<Sandbox, "mounts">): MountedProjectDrive | null {
  for (const [root, mount] of Object.entries(sandbox.mounts ?? {})) {
    const projectId = root.split("/").at(-1);
    const name = deriveProjectDriveName(projectId);
    if (
      name &&
      mount.drive === name &&
      (mount.mode === "read-write" || mount.mode === "snapshot") &&
      root === projectDriveCacheRoot(projectId as string)
    ) {
      return { name, cacheRoot: root, mode: mount.mode };
    }
  }
  return null;
}

export function mountedProjectDriveName(sandbox: Pick<Sandbox, "mounts">): string | null {
  return mountedProjectDrive(sandbox)?.name ?? null;
}

export function parseProjectDriveRecord(raw: Buffer): ProjectDriveRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(raw.toString("utf-8"));
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (Object.keys(value).sort().join(",") !== "driveName,files,version") return null;
  const record = value as Partial<ProjectDriveRecord>;
  if (
    record.version !== PROJECT_DRIVE_RECORD_VERSION ||
    typeof record.driveName !== "string" ||
    deriveProjectDriveName(record.driveName.slice(5)) !== record.driveName ||
    !record.files ||
    typeof record.files !== "object" ||
    Array.isArray(record.files)
  )
    return null;
  const entries = Object.entries(record.files);
  if (entries.length > MAX_WORKSPACE_PULL_MANIFEST_ENTRIES) return null;
  for (const [path, digest] of entries) {
    if (!isProjectDriveCachePath(path) || typeof digest !== "string" || !SHA256.test(digest)) return null;
  }
  return record as ProjectDriveRecord;
}

/**
 * `<artifacts>/projects/<id>` and legacy `<artifacts>/<taskId>` workspaces both
 * keep their record at `<artifacts>/.somic-project-drive/<workspace name>.json`.
 */
function projectDriveRecordLocation(workspaceDir: string): { artifactsRoot: string; relativePath: string } {
  const root = resolve(workspaceDir);
  const parent = dirname(root);
  return {
    artifactsRoot: basename(parent) === "projects" ? dirname(parent) : parent,
    relativePath: `${PROJECT_DRIVE_RECORD_STORE_DIRECTORY}/${basename(root)}.json`,
  };
}

export function resolveProjectDriveRecordPath(workspaceDir: string): string {
  const location = projectDriveRecordLocation(workspaceDir);
  return join(location.artifactsRoot, location.relativePath);
}

export async function readProjectDriveRecord(
  workspaceDir: string,
  driveName: string,
): Promise<ProjectDriveRecord | null> {
  const location = projectDriveRecordLocation(workspaceDir);
  let rootFd: number | null = null;
  try {
    rootFd = openSync(location.artifactsRoot, DIRECTORY_OPEN_FLAGS);
    const result = readFileAtBoundedResult(rootFd, location.relativePath, MAX_WORKSPACE_PULL_MANIFEST_BYTES);
    if (result.kind !== "data") return null;
    const record = parseProjectDriveRecord(result.data);
    return record?.driveName === driveName ? record : null;
  } catch {
    return null;
  } finally {
    if (rootFd !== null) closeSync(rootFd);
  }
}

async function writeProjectDriveRecord(workspaceDir: string, record: ProjectDriveRecord): Promise<boolean> {
  const parsed = parseProjectDriveRecord(Buffer.from(JSON.stringify(record)));
  if (!parsed) return false;
  const contents = Buffer.from(`${JSON.stringify(parsed)}\n`);
  if (contents.byteLength > MAX_WORKSPACE_PULL_MANIFEST_BYTES) return false;
  const location = projectDriveRecordLocation(workspaceDir);
  let rootFd: number | null = null;
  try {
    rootFd = openSync(location.artifactsRoot, DIRECTORY_OPEN_FLAGS);
    writeFileAt(rootFd, location.relativePath, contents);
    return true;
  } catch {
    return false;
  } finally {
    if (rootFd !== null) closeSync(rootFd);
  }
}

export async function invalidateProjectDriveRecord(workspaceDir: string): Promise<boolean> {
  const location = projectDriveRecordLocation(workspaceDir);
  let rootFd: number | null = null;
  try {
    rootFd = openSync(location.artifactsRoot, DIRECTORY_OPEN_FLAGS);
    return unlinkFileAt(rootFd, location.relativePath);
  } catch (error) {
    // No artifacts root means no record under it, the same as unlinkFileAt's missing folder or file.
    return rootFd === null && error instanceof Error && "code" in error && error.code === "ENOENT";
  } finally {
    if (rootFd !== null) closeSync(rootFd);
  }
}

export async function createProjectDriveMount(input: {
  projectId: string | null | undefined;
  credentials: Record<string, unknown>;
}): Promise<Record<string, Drive> | null> {
  const driveName = deriveProjectDriveName(input.projectId);
  if (!driveName) return null;
  try {
    const drive = await Drive.getOrCreate({
      ...input.credentials,
      name: driveName,
      maxSize: PROJECT_DRIVE_MAX_SIZE_BYTES,
    });
    return { [projectDriveCacheRoot(input.projectId as string)]: drive };
  } catch {
    return null;
  }
}

export async function createSandboxWithProjectDrive<T>(input: {
  projectId: string | null | undefined;
  credentials: Record<string, unknown>;
  create: (mounts?: Record<string, ProjectDriveMount>) => Promise<T>;
}): Promise<T> {
  const mounts = await createProjectDriveMount(input);
  if (!mounts) return input.create();
  try {
    return await input.create(mounts);
  } catch (error) {
    if (isDriveAttachedError(error)) {
      const [root, drive] = Object.entries(mounts)[0] as [string, Drive];
      try {
        return await input.create({ [root]: drive.snapshot() });
      } catch {
        return input.create();
      }
    }
    // A Drive can disappear or become unavailable after getOrCreate. Any
    // mounted create failure gets one ordinary no-mount retry; plain creates
    // never pass through this branch.
    return input.create();
  }
}

/** The SDK reports the HTTP status on `response`, not on the error itself. */
export function isDriveAttachedError(error: unknown): boolean {
  if (!(error instanceof APIError)) return false;
  const body = error.json as { error?: { code?: unknown } } | undefined;
  return error.response?.status === 409 && body?.error?.code === "drive_attached";
}

async function findProjectDrive(name: string, credentials: Record<string, unknown>): Promise<Drive | null> {
  const drives = await (await Drive.list({ ...credentials, namePrefix: name, sortBy: "name" })).toArray();
  return drives.find((drive) => drive.name === name) ?? null;
}

async function clearStoppedSandboxMounts(sandbox: Pick<Sandbox, "update">): Promise<void> {
  await sandbox.update({ mounts: {} });
}

export async function wakeStoppedSandboxWithProjectDrive(input: {
  sandbox: Sandbox;
  sandboxName: string;
  projectId: string | null | undefined;
  credentials: Record<string, unknown>;
  resume: () => Promise<Sandbox>;
}): Promise<Sandbox> {
  const name = deriveProjectDriveName(input.projectId);
  if (!name) {
    await clearStoppedSandboxMounts(input.sandbox).catch(() => {});
    return input.resume();
  }
  const root = projectDriveCacheRoot(input.projectId as string);
  let mountedMode: ProjectDriveMode | null = null;
  let drive: Drive | null = null;
  try {
    drive = await findProjectDrive(name, input.credentials);
    const heldElsewhere = Boolean(drive?.currentSandboxName && drive.currentSandboxName !== input.sandboxName);
    const mounts = drive ? { [root]: heldElsewhere ? drive.snapshot() : drive } : {};
    await input.sandbox.update({ mounts });
    mountedMode = drive ? (heldElsewhere ? "snapshot" : "read-write") : null;
  } catch {
    await clearStoppedSandboxMounts(input.sandbox).catch(() => {});
  }
  try {
    return await input.resume();
  } catch (error) {
    // A busy drive must never fail a wake, even when the reconcile above could
    // not update the stopped sandbox's mounts; any other error is the caller's.
    if (!mountedMode && !isDriveAttachedError(error)) throw error;
    // The cache must never fail a wake, but the first failure stays visible. A
    // failure the mount did not cause fails the second wake the same way.
    log.warn("project drive wake failed; waking again without the cache", {
      drive: name,
      mode: mountedMode,
      error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
    });
    if (mountedMode === "read-write" && drive && isDriveAttachedError(error)) {
      try {
        await input.sandbox.update({ mounts: { [root]: drive.snapshot() } });
        return await input.resume();
      } catch {
        await clearStoppedSandboxMounts(input.sandbox).catch(() => {});
        return input.resume();
      }
    }
    await clearStoppedSandboxMounts(input.sandbox).catch(() => {});
    return input.resume();
  }
}

async function hostDigestForRecordPath(workspaceDir: string, path: string): Promise<string | null> {
  if (!isProjectDriveCachePath(path)) return null;
  const expected = resolve(workspaceDir, path);
  if (expected !== join(resolve(workspaceDir), path)) return null;
  try {
    if ((await realpath(expected)) !== expected) return null;
    const stat = await lstat(expected);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BRIDGE_FILE_BYTES) return null;
    const handle = await open(expected, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const bytes = await handle.readFile();
      return bytes.byteLength === stat.size ? createHash("sha256").update(bytes).digest("hex") : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

interface ProjectDriveTenantOwner {
  uid: number;
  gid: number;
}

const PROJECT_DRIVE_FILTER_REGULAR_SCRIPT = String.raw`
import { lstat, readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
const [partsRoot, sourceRoot, pairsRaw] = process.argv.slice(1);
const chunks = [];
if (partsRoot === "-") {
  chunks.push(Buffer.from(await Bun.stdin.arrayBuffer()));
} else try {
  for (const name of (await Array.fromAsync(new Bun.Glob("part-*").scan({ cwd: partsRoot, onlyFiles: true }))).sort()) {
    chunks.push(await readFile(join(partsRoot, name)));
  }
} catch {}
const fields = Buffer.concat(chunks).toString("utf8").split("\0");
if (fields.at(-1) === "") fields.pop();
const step = pairsRaw === "1" ? 2 : 1;
for (let index = 0; index + step - 1 < fields.length; index += step) {
  const rel = fields[index];
  if (!rel || rel.startsWith("/") || rel.split("/").some((part) => !part || part === "." || part === "..")) continue;
  let current = resolve(sourceRoot);
  let safe = true;
  for (const part of rel.split("/")) {
    current = join(current, part);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) { safe = false; break; }
    } catch { safe = false; break; }
  }
  if (!safe || !current.startsWith(resolve(sourceRoot) + sep) || !(await lstat(current)).isFile()) continue;
  process.stdout.write(Buffer.concat([Buffer.from(rel), Buffer.from([0])]));
}`.trim();

const PROJECT_DRIVE_REMOVE_SCRIPT = String.raw`
import { readFile, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
const [partsRoot, cacheRoot, pairsRaw] = process.argv.slice(1);
const chunks = [];
try {
  for (const name of (await Array.fromAsync(new Bun.Glob("part-*").scan({ cwd: partsRoot, onlyFiles: true }))).sort()) {
    chunks.push(await readFile(join(partsRoot, name)));
  }
} catch {}
const root = resolve(cacheRoot);
const fields = Buffer.concat(chunks).toString("utf8").split("\0");
const step = pairsRaw === "1" ? 2 : 1;
for (let index = 0; index < fields.length; index += step) {
  const rel = fields[index];
  const target = resolve(root, rel);
  if (rel && target.startsWith(root + sep)) await rm(target, { force: true });
}`.trim();

const PROJECT_DRIVE_VERIFY_SCRIPT = String.raw`
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, lstat, readFile, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
const [partsRoot, rootRaw, chmodRaw] = process.argv.slice(1);
const chunks = [];
if (partsRoot === "-") {
  chunks.push(Buffer.from(await Bun.stdin.arrayBuffer()));
} else try {
  for (const name of (await Array.fromAsync(new Bun.Glob("part-*").scan({ cwd: partsRoot, onlyFiles: true }))).sort()) {
    chunks.push(await readFile(join(partsRoot, name)));
  }
} catch {}
const fields = Buffer.concat(chunks).toString("utf8").split("\0");
if (fields.at(-1) === "") fields.pop();
const root = resolve(rootRaw);
for (let index = 0; index + 1 < fields.length; index += 2) {
  const [rel, expected] = [fields[index], fields[index + 1]];
  const target = resolve(root, rel);
  if (!rel || !target.startsWith(root + sep)) continue;
  try {
    const stat = await lstat(target);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("not regular");
    if (chmodRaw === "1") await chmod(target, 0o644);
    const hash = createHash("sha256");
    await new Promise((resolveHash, rejectHash) => createReadStream(target).on("data", (chunk) => hash.update(chunk)).on("error", rejectHash).on("end", resolveHash));
    const digest = hash.digest("hex");
    if (digest !== expected) { if (chmodRaw !== "1") await rm(target, { force: true }); continue; }
    process.stdout.write(Buffer.concat([Buffer.from(rel), Buffer.from([0]), Buffer.from(digest), Buffer.from([0])]));
  } catch { if (chmodRaw !== "1") await rm(target, { force: true }).catch(() => {}); }
}`.trim();

export const PROJECT_DRIVE_PREFILL_SCRIPT = [
  "set -euo pipefail",
  "project=$1; cache=$2; parent=$3; lists=$4; uid=$5; gid=$6; secure=$7; filter=$8; verify=$9",
  "transfer=${lists%/*}; trap 'rm -rf -- \"$transfer\"' EXIT",
  'if test -n "$parent"; then test -d "$parent" && test ! -L "$parent" || exit 1; owner=$(stat -c "%u:%g" -- "$parent"); mode=$(stat -c "%a" -- "$parent"); if test "$owner:$mode" != "0:0:700"; then chown root:root -- "$parent"; chmod 700 -- "$parent"; fi; fi',
  'if test "$secure" = 1; then owner=$(stat -c "%u:%g" -- "$cache"); mode=$(stat -c "%a" -- "$cache"); if test "$owner:$mode" != "0:0:700"; then chown root:root -- "$cache"; chmod 700 -- "$cache"; fi; fi',
  'if test -z "$uid"; then uid=$(id -u vercel-sandbox); gid=$(id -g vercel-sandbox); fi',
  'if test "$uid:$gid" = "$(id -u):$(id -g)"; then tenant=(); else tenant=(setpriv --reuid="$uid" --regid="$gid" --clear-groups); fi',
  '"${tenant[@]}" sh -c \'umask 022; mkdir -p -- "$1"\' prefill-mkdir "$project"',
  // Nothing eligible stages no list; the cache is already secured above, so
  // this is an ordinary empty prefill rather than a pipefail on a missing dir.
  'test -d "$lists" || exit 0',
  'find "$lists" -maxdepth 1 -type f -name \'part-*\' -print0 2>/dev/null | sort -z | xargs -0 -r cat -- | bun -e "$filter" - "$cache" 1 | tar -C "$cache" --null --no-recursion --hard-dereference -T - -cf - | "${tenant[@]}" sh -c \'umask 022; tar -C "$1" -xf - --no-same-owner --no-same-permissions\' prefill-extract "$project"',
  'find "$lists" -maxdepth 1 -type f -name \'part-*\' -print0 2>/dev/null | sort -z | xargs -0 -r cat -- | "${tenant[@]}" bun -e "$verify" - "$project" 1',
].join("\n");

export const PROJECT_DRIVE_REFRESH_SCRIPT = [
  "set -euo pipefail",
  "project=$1; cache=$2; changed=$3; removed=$4; transfer=$5; uid=$6; gid=$7; secure=$8; timeout_seconds=$9; filter=${10}; remove=${11}; verify=${12}; reset=${13}",
  "trap 'rm -rf -- \"$transfer\"' EXIT",
  'if test "$secure" = 1; then owner=$(stat -c "%u:%g" -- "$cache"); mode=$(stat -c "%a" -- "$cache"); if test "$owner:$mode" != "0:0:700"; then chown root:root -- "$cache"; chmod 700 -- "$cache"; fi; fi',
  'if test -z "$uid"; then uid=$(id -u vercel-sandbox); gid=$(id -g vercel-sandbox); fi',
  'if test "$uid:$gid" = "$(id -u):$(id -g)"; then tenant=(); else tenant=(setpriv --reuid="$uid" --regid="$gid" --clear-groups); fi',
  // A refresh or prefill killed mid-copy leaves its staging folders on the drive;
  // nothing else ever removes them, so each refresh clears every earlier one.
  'find "$cache" -mindepth 1 -maxdepth 1 \\( -name ".somic-refresh.*" -o -name ".somic-refresh-list-*" -o -name ".somic-prefill-*" \\) ! -path "$transfer" -exec rm -rf -- {} +',
  // With no host record the cache contents are unknown, so a file deleted from
  // the project (a removed .env, say) could otherwise live on in the drive.
  'if test "$reset" = 1; then find "$cache" -mindepth 1 -maxdepth 1 ! -path "$transfer" ! -name lost+found -exec rm -rf -- {} +; fi',
  'bun -e "$remove" "$removed" "$cache" 0',
  'bun -e "$remove" "$changed" "$cache" 1',
  // A turn that only deleted files stages no changed list at all; under
  // pipefail a find over that missing directory would fail the whole refresh.
  'test -d "$changed" || exit 0',
  'stage=$(mktemp -d "$cache/.somic-refresh.XXXXXX"); trap \'rm -rf -- "$stage" "$transfer"\' EXIT',
  'find "$changed" -maxdepth 1 -type f -name \'part-*\' -print0 2>/dev/null | sort -z | xargs -0 -r cat -- | "${tenant[@]}" bun -e "$filter" - "$project" 1 | "${tenant[@]}" timeout "${timeout_seconds}s" tar -C "$project" --null --no-recursion --hard-dereference -T - -cf - | tar -C "$stage" -xf - --no-same-owner --no-same-permissions',
  'test -z "$(find "$stage" ! -type d ! -type f -print -quit)"',
  'bun -e "$verify" "$changed" "$stage" 0',
  // Hard links: the stage lives on the same drive, so this needs no second copy
  // of the changed files. A plain copy doubled a first fill and ran a project
  // near the drive's size cap out of space.
  'cp -a --link --remove-destination -- "$stage/." "$cache/"',
].join("\n");

function encodeProjectDriveList(entries: readonly (readonly [string, string?])[]): Buffer[] {
  const chunks: Buffer[] = [];
  let current: Buffer[] = [];
  let currentBytes = 0;
  for (const [path, digest] of entries) {
    const encoded = Buffer.from(`${path}\0${digest === undefined ? "" : `${digest}\0`}`);
    if (currentBytes > 0 && currentBytes + encoded.byteLength > PROJECT_DRIVE_LIST_CHUNK_BYTES) {
      chunks.push(Buffer.concat(current));
      current = [];
      currentBytes = 0;
    }
    current.push(encoded);
    currentBytes += encoded.byteLength;
  }
  if (currentBytes > 0) chunks.push(Buffer.concat(current));
  return chunks;
}

async function stageProjectDriveList(
  sandbox: SandboxHandle,
  root: string,
  entries: readonly (readonly [string, string?])[],
): Promise<void> {
  if (!sandbox.writePrivateAuthFile) throw new Error("Sandbox root file transport is unavailable");
  const chunks = encodeProjectDriveList(entries);
  // The private transport creates only its root's last segment, so anchor it one
  // level up (the per-call transfer dir, whose parent is the mounted cache root).
  const transportRoot = posix.dirname(root);
  for (let index = 0; index < chunks.length; index++) {
    await sandbox.writePrivateAuthFile(
      posix.join(root, `part-${String(index).padStart(6, "0")}`),
      transportRoot,
      chunks[index] as Buffer,
    );
  }
}

export async function prefillProjectWorkspaceFromDrive(input: {
  sandbox: SandboxHandle;
  workspaceDir: string;
  projectRoot: string;
  freshSession: boolean;
  tenantOwner?: ProjectDriveTenantOwner;
  cacheRootForTest?: string;
}): Promise<Map<string, string>> {
  const copied = new Map<string, string>();
  if (!input.freshSession || !input.sandbox.projectDriveName || !input.sandbox.projectDriveMode) return copied;
  const cacheRoot = input.cacheRootForTest ?? projectDriveCacheRoot(input.sandbox.projectDriveName.slice(5));
  try {
    const record = await readProjectDriveRecord(input.workspaceDir, input.sandbox.projectDriveName);
    const eligible: [string, string][] = [];
    for (const [path, digest] of Object.entries(record?.files ?? {})) {
      if ((await hostDigestForRecordPath(input.workspaceDir, path)) === digest) eligible.push([path, digest]);
    }
    const transferParent =
      input.sandbox.projectDriveMode === "snapshot" && !input.cacheRootForTest ? PROJECT_DRIVE_CACHE_PARENT : cacheRoot;
    const transferRoot = posix.join(transferParent, `.somic-prefill-${randomUUID()}`);
    const listRoot = posix.join(transferRoot, "paths");
    await stageProjectDriveList(input.sandbox, listRoot, eligible);
    const result = await input.sandbox.runCommand(
      "bash",
      [
        "-c",
        PROJECT_DRIVE_PREFILL_SCRIPT,
        "project-drive-prefill",
        input.projectRoot,
        cacheRoot,
        input.cacheRootForTest ? "" : PROJECT_DRIVE_CACHE_PARENT,
        listRoot,
        input.tenantOwner ? String(input.tenantOwner.uid) : "",
        input.tenantOwner ? String(input.tenantOwner.gid) : "",
        !input.cacheRootForTest && input.sandbox.projectDriveMode === "read-write" ? "1" : "0",
        PROJECT_DRIVE_FILTER_REGULAR_SCRIPT,
        PROJECT_DRIVE_VERIFY_SCRIPT,
      ],
      { trustedControlPlane: "file-bridge", timeoutMs: PULL_ENUMERATION_TIMEOUT_MS + 10_000 },
    );
    if (result.exitCode !== 0) {
      // A failed prefill only costs speed (everything is pushed), but it must be visible.
      log.warn("project drive prefill failed; pushing every file", {
        drive: input.sandbox.projectDriveName,
        mode: input.sandbox.projectDriveMode,
        exit_code: result.exitCode,
        stderr: result.stderr.slice(0, 500),
      });
      return new Map();
    }
    const fields = result.stdout.split("\0");
    if (fields.at(-1) === "") fields.pop();
    if (fields.length % 2 !== 0) return new Map();
    for (let index = 0; index < fields.length; index += 2) {
      const path = fields[index] as string;
      const digest = fields[index + 1] as string;
      if (record?.files[path] === digest) copied.set(path, digest);
    }
  } catch (error) {
    log.warn("project drive prefill failed; pushing every file", {
      drive: input.sandbox.projectDriveName,
      mode: input.sandbox.projectDriveMode,
      error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
    });
    return new Map();
  }
  return copied;
}

export async function refreshProjectDriveCache(input: {
  sandbox: SandboxHandle;
  workspaceDir: string;
  projectRoot: string;
  acceptedFiles: readonly { path: string; digest: string }[];
  tenantOwner?: ProjectDriveTenantOwner;
  cacheRootForTest?: string;
}): Promise<boolean> {
  const driveName = input.sandbox.projectDriveName;
  if (!driveName || input.sandbox.projectDriveMode !== "read-write") return false;
  const previous = await readProjectDriveRecord(input.workspaceDir, driveName);
  if (!(await invalidateProjectDriveRecord(input.workspaceDir))) return false;
  try {
    const cacheRoot = input.cacheRootForTest ?? projectDriveCacheRoot(driveName.slice(5));
    if (input.acceptedFiles.length > MAX_WORKSPACE_PULL_MANIFEST_ENTRIES) {
      throw new Error("Project drive refresh manifest exceeds its entry cap");
    }
    const accepted = new Map(
      input.acceptedFiles
        .filter((file) => isProjectDriveCachePath(file.path) && SHA256.test(file.digest))
        .map((file) => [file.path, file.digest]),
    );
    const changed = [...accepted].filter(([path, digest]) => previous?.files[path] !== digest).map(([path]) => path);
    const removed = Object.keys(previous?.files ?? {}).filter((path) => !accepted.has(path));
    const transferRoot = posix.join(cacheRoot, `.somic-refresh-list-${randomUUID()}`);
    const changedRoot = posix.join(transferRoot, "changed");
    const removedRoot = posix.join(transferRoot, "removed");
    await stageProjectDriveList(
      input.sandbox,
      changedRoot,
      changed.map((path) => [path, accepted.get(path) as string]),
    );
    await stageProjectDriveList(
      input.sandbox,
      removedRoot,
      removed.map((path) => [path]),
    );
    const verified = new Map<string, string>();
    if (changed.length > 0 || removed.length > 0 || !previous) {
      const result = await input.sandbox.runCommand(
        "bash",
        [
          "-c",
          PROJECT_DRIVE_REFRESH_SCRIPT,
          "project-drive-refresh",
          input.projectRoot,
          cacheRoot,
          changedRoot,
          removedRoot,
          transferRoot,
          input.tenantOwner ? String(input.tenantOwner.uid) : "",
          input.tenantOwner ? String(input.tenantOwner.gid) : "",
          input.cacheRootForTest ? "0" : "1",
          String(Math.ceil(PULL_ENUMERATION_TIMEOUT_MS / 1000)),
          PROJECT_DRIVE_FILTER_REGULAR_SCRIPT,
          PROJECT_DRIVE_REMOVE_SCRIPT,
          PROJECT_DRIVE_VERIFY_SCRIPT,
          previous ? "0" : "1",
        ],
        { trustedControlPlane: "file-bridge", timeoutMs: PULL_ENUMERATION_TIMEOUT_MS + 10_000 },
      );
      if (result.exitCode !== 0) {
        throw new Error(
          `Failed to refresh project drive cache (exit ${result.exitCode}): ${result.stderr.slice(0, 500)}`,
        );
      }
      const fields = result.stdout.split("\0");
      if (fields.at(-1) === "") fields.pop();
      if (fields.length % 2 !== 0) throw new Error("Malformed project drive refresh result");
      for (let index = 0; index < fields.length; index += 2) {
        const path = fields[index] as string;
        const digest = fields[index + 1] as string;
        if (accepted.get(path) === digest) verified.set(path, digest);
      }
    }
    const files: Record<string, string> = {};
    for (const [path, digest] of Object.entries(previous?.files ?? {})) {
      if (!accepted.has(path) || changed.includes(path)) continue;
      files[path] = digest;
    }
    for (const [path, digest] of verified) files[path] = digest;
    return await writeProjectDriveRecord(input.workspaceDir, {
      version: PROJECT_DRIVE_RECORD_VERSION,
      driveName,
      files,
    });
  } catch (error) {
    // No record means the next fresh session pushes everything; say why.
    log.warn("project drive cache refresh failed; next fresh session pushes every file", {
      drive: driveName,
      mode: input.sandbox.projectDriveMode,
      error: error instanceof Error ? error.message.slice(0, 600) : String(error).slice(0, 600),
    });
    await invalidateProjectDriveRecord(input.workspaceDir);
    return false;
  }
}

async function stopProjectDriveHolder(
  drive: Drive,
  projectId: string,
  credentials: Record<string, unknown>,
): Promise<void> {
  const holder = drive.currentSandboxName;
  if (!holder) return;
  if (taskIdFromChatSandboxName(holder) === null && projectIdFromProjectVmName(holder) !== projectId) return;
  try {
    const sandbox = await Sandbox.get({ ...credentials, name: holder, resume: false } as Parameters<
      typeof Sandbox.get
    >[0]);
    await sandbox.stop();
  } catch (error) {
    log.warn("project drive holder stop failed during account deletion", {
      drive: drive.name,
      holder,
      error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
    });
  }
}

export async function deleteProjectDriveForAccount(
  projectId: string,
  options: { enabled?: boolean; credentials?: Record<string, unknown>; wait?: (ms: number) => Promise<unknown> } = {},
): Promise<"skipped" | "deleted" | "absent" | "remaining"> {
  if (options.enabled === false) return "skipped";
  if (!options.credentials) throw new Error("Vercel credentials are required for project drive deletion");
  const name = deriveProjectDriveName(projectId);
  if (!name) return "absent";
  // The old per-chat cache Drive, the project VM's 1 TiB Drive and its earlier
  // 32 GiB `pdrive-` Drive (in use until the switch, kept after it) all hold this project's files.
  const results = [
    await deleteNamedProjectDrive(name, projectId, options),
    await deleteNamedProjectDrive(projectVmDriveName(projectId), projectId, options),
    await deleteNamedProjectDrive(legacyProjectVmDriveName(projectId), projectId, options),
  ];
  if (results.includes("remaining")) return "remaining";
  return results.includes("deleted") ? "deleted" : "absent";
}

async function deleteNamedProjectDrive(
  name: string,
  projectId: string,
  options: { credentials?: Record<string, unknown>; wait?: (ms: number) => Promise<unknown> },
): Promise<"deleted" | "absent" | "remaining"> {
  if (!options.credentials) throw new Error("Vercel credentials are required for project drive deletion");
  const drive = await findProjectDrive(name, options.credentials);
  if (!drive) return "absent";
  let holderStopped = false;
  for (let attempt = 1; attempt <= PROJECT_DRIVE_DELETE_RETRY_ATTEMPTS; attempt++) {
    try {
      await drive.delete();
      break;
    } catch (error) {
      if (!isDriveAttachedError(error)) throw error;
      // Deleting a chat does not stop its parked VM, which keeps the drive
      // attached for up to the idle window. Only this project's chats and its
      // own project VM can mount this drive, so that holder belongs to the
      // account being deleted.
      if (!holderStopped) {
        holderStopped = true;
        await stopProjectDriveHolder(drive, projectId, options.credentials);
      }
      if (attempt === PROJECT_DRIVE_DELETE_RETRY_ATTEMPTS) break;
      await (options.wait ?? sleep)(PROJECT_DRIVE_DELETE_RETRY_DELAY_MS);
    }
  }
  return (await findProjectDrive(name, options.credentials)) ? "remaining" : "deleted";
}
