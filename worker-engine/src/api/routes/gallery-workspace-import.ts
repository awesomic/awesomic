import { closeSync, openSync } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, readdir, readFile, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { DIRECTORY_OPEN_FLAGS, renameDirectoryEntryExclusive } from "@/agent/directory-fd.ts";
import { copyTaskWorkspace } from "@/agent/duplicate-task.ts";
import { openFilesWrite } from "@/project-files/drive-write-through.ts";

const SAFE_TASK_ID = /^[A-Za-z0-9-]+$/;
const OWNER_MARKER = ".gallery-clone-owner.json";
const RECEIPT_DIR = ".gallery-clone-receipts";

interface ImportReceipt {
  version: 1;
  nonce: string;
  source_cwd: string;
  target_path: string;
  staging_path: string;
}

async function readReceipt(path: string): Promise<ImportReceipt | null> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as Partial<ImportReceipt>;
    return value.version === 1 &&
      typeof value.nonce === "string" &&
      typeof value.source_cwd === "string" &&
      typeof value.target_path === "string" &&
      typeof value.staging_path === "string"
      ? (value as ImportReceipt)
      : null;
  } catch {
    return null;
  }
}

async function markerMatches(targetPath: string, receipt: ImportReceipt): Promise<boolean> {
  const marker = await readReceipt(join(targetPath, OWNER_MARKER));
  return marker?.nonce === receipt.nonce && marker.target_path === receipt.target_path;
}

async function publishOwnedWorkspace(input: {
  sourceCwd: string;
  artifactsDir: string;
  stagingParent: string;
  stagingPrefix: string;
  targetParent: string;
  targetName: string;
  taskId: string;
}): Promise<void> {
  const sourceCwd = resolve(input.sourceCwd);
  const targetPath = resolve(input.targetParent, input.targetName);
  const receiptRoot = join(resolve(input.artifactsDir), RECEIPT_DIR);
  const receiptPath = join(receiptRoot, `${input.taskId}.json`);
  await mkdir(receiptRoot, { recursive: true, mode: 0o700 });

  const prior = await readReceipt(receiptPath);
  if (
    !prior &&
    (await lstat(receiptPath)
      .then(() => true)
      .catch(() => false))
  ) {
    // Canonical receipts are published only after a complete fsynced temp
    // write. An invalid file in this server-owned directory is therefore an
    // interrupted legacy write, not user workspace data.
    await rm(receiptPath, { force: true });
  }
  if (prior) {
    if (prior.source_cwd !== sourceCwd || prior.target_path !== targetPath) {
      throw new Error("Gallery workspace import receipt belongs to a different clone");
    }
    if (await markerMatches(targetPath, prior)) return;

    // A crash before the exclusive publish can leave only server-owned
    // staging. Reap exactly the path named by the protected receipt, never a
    // caller-derived final workspace path, then restart the import.
    const stagingParent = resolve(input.stagingParent);
    if (
      dirname(prior.staging_path) !== stagingParent ||
      !basename(prior.staging_path).startsWith(input.stagingPrefix)
    ) {
      throw new Error("Gallery workspace import receipt has an invalid staging path");
    }
    await rm(prior.staging_path, { recursive: true, force: true });
    await rm(receiptPath, { force: true });
    await rmdir(receiptRoot).catch(() => undefined);
  }

  await mkdir(input.stagingParent, { recursive: true });
  const stagingCwd = await mkdtemp(join(input.stagingParent, input.stagingPrefix));
  const receipt: ImportReceipt = {
    version: 1,
    nonce: crypto.randomUUID(),
    source_cwd: sourceCwd,
    target_path: targetPath,
    staging_path: resolve(stagingCwd),
  };
  let published = false;
  let ownsReceipt = false;
  const receiptTempPath = join(receiptRoot, `.${input.taskId}.${receipt.nonce}.tmp`);

  try {
    const receiptHandle = await open(receiptTempPath, "wx", 0o600);
    try {
      await receiptHandle.writeFile(JSON.stringify(receipt));
      await receiptHandle.sync();
    } finally {
      await receiptHandle.close();
    }
    // Hard-link publication is atomic and no-replace. The canonical name can
    // never expose a partial JSON write, even if the worker dies mid-create.
    await link(receiptTempPath, receiptPath);
    ownsReceipt = true;
    await unlink(receiptTempPath);
    await copyTaskWorkspace(sourceCwd, stagingCwd);
    await writeFile(join(stagingCwd, OWNER_MARKER), JSON.stringify(receipt), { mode: 0o600 });
    await mkdir(input.targetParent, { recursive: true });

    const stagingParentFd = openSync(input.stagingParent, DIRECTORY_OPEN_FLAGS);
    let targetParentFd: number | null = null;
    try {
      targetParentFd = openSync(input.targetParent, DIRECTORY_OPEN_FLAGS);
      renameDirectoryEntryExclusive(stagingParentFd, basename(stagingCwd), targetParentFd, input.targetName);
      published = true;
    } finally {
      if (targetParentFd !== null) closeSync(targetParentFd);
      closeSync(stagingParentFd);
    }
  } finally {
    if (!published) {
      await rm(stagingCwd, { recursive: true, force: true });
      await rm(receiptTempPath, { force: true });
      if (ownsReceipt) {
        await rm(receiptPath, { force: true });
        await rmdir(receiptRoot).catch(() => undefined);
      }
    }
  }
}

/**
 * Publish a frozen Trend as a task-private workspace without ever merging into
 * or replacing a path that already exists. The caller-provided idempotency UUID
 * therefore cannot be used to overwrite an unrelated orphan directory.
 */
export async function importGalleryTaskWorkspace(
  sourceCwd: string,
  artifactsDir: string,
  taskId: string,
): Promise<void> {
  if (!SAFE_TASK_ID.test(taskId)) throw new Error("Gallery task workspace import received an invalid task id");

  await publishOwnedWorkspace({
    sourceCwd,
    artifactsDir,
    stagingParent: artifactsDir,
    stagingPrefix: `.gallery-task-import-${taskId}-`,
    targetParent: artifactsDir,
    targetName: taskId,
    taskId,
  });
}

/**
 * Publish a frozen Trend into a shared project as one task-owned directory.
 * The only canonical-tree mutation is an atomic, no-replace directory rename:
 * a crash can leave disposable staging behind, but can never expose a partial
 * design or overwrite a concurrent project writer.
 */
export async function importGalleryWorkspace(
  sourceCwd: string,
  projectCwd: string,
  taskId: string,
  artifactsDir = dirname(dirname(projectCwd)),
): Promise<string> {
  if (!SAFE_TASK_ID.test(taskId)) throw new Error("Gallery workspace import received an invalid task id");

  const sourcePath = `trend-${taskId}`;
  const projectParent = dirname(projectCwd);
  await publishOwnedWorkspace({
    sourceCwd,
    artifactsDir,
    stagingParent: projectParent,
    stagingPrefix: `.gallery-workspace-import-${taskId}-`,
    targetParent: projectCwd,
    targetName: sourcePath,
    taskId,
  });
  return sourcePath;
}

/** Regular files under `root`, project-relative with `/`, never following a link. */
async function listRegularFiles(root: string, prefix = ""): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await listRegularFiles(root, rel)));
    else if (entry.isFile() && rel !== OWNER_MARKER) files.push(rel);
  }
  return files;
}

/**
 * On a project whose Drive is the single source of truth, the remixed design
 * must land on the Drive, not only in the host copy: every file of the
 * published `sourcePath` folder is added there (never replacing a file, so a
 * replayed clone is a no-op), and the mirror brings it into Files. Other
 * projects keep the host import alone.
 */
export async function landGalleryImportOnDrive(
  projectId: string,
  projectCwd: string,
  sourcePath: string,
): Promise<void> {
  await using filesWrite = await openFilesWrite(projectId);
  const drive = filesWrite.drive;
  if (!drive) return;
  const root = resolve(projectCwd, sourcePath);
  // The folder is the touched path, so the mirror refresh covers the whole remix.
  await drive.apply([{ kind: "make_directory", path: sourcePath }]);
  for (const rel of await listRegularFiles(root)) {
    await drive.lease.writeFile(`${sourcePath}/${rel}`, new Uint8Array(await readFile(join(root, rel))), {
      exclusive: true,
    });
  }
}
