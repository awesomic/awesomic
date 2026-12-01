import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CHAT_CONTEXT_CLEANUP_MAX_DEPTH } from "@/agent/chat-context-cleanup.ts";
import { DIRECTORY_OPEN_FLAGS } from "@/agent/directory-fd.ts";
import { copyOpenedFile, readOpenedFile, walkSingleLinkTree } from "@/api/lib/descriptor-bound-file.ts";
import { ARCHIVE_MAX_FILES } from "@/api/routes/files-archive.ts";
import { WorkspaceTreeTooDeepError } from "@/shared/errors.ts";

const WORKER_ROOT = resolve(import.meta.dir, "../../../..");

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "descriptor-walk-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Every file the walk visits, by path, with the bytes read from the descriptor it was handed. */
async function walkedFiles(directory: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const fd = openSync(directory, DIRECTORY_OPEN_FLAGS);
  try {
    await walkSingleLinkTree(fd, {
      admit: () => true,
      visit: async (entry) => {
        if (entry.kind === "file") files[entry.path] = (await readOpenedFile(entry.fd, entry.size)).toString("utf8");
        return undefined;
      },
    });
  } finally {
    closeSync(fd);
  }
  return files;
}

describe("copyOpenedFile", () => {
  test("writes every byte when the destination takes only part of each chunk", async () => {
    const bytes = Buffer.from(Array.from({ length: 10_000 }, (_, i) => i % 251));
    await writeFile(join(root, "source.bin"), bytes);
    const written: Buffer[] = [];
    const fd = openSync(join(root, "source.bin"), "r");
    try {
      await copyOpenedFile(fd, {
        write: async (buffer: Buffer, offset = 0, length = buffer.length - offset) => {
          const bytesWritten = Math.min(length, 7);
          written.push(Buffer.from(buffer.subarray(offset, offset + bytesWritten)));
          return { bytesWritten, buffer };
        },
      } as never);
    } finally {
      closeSync(fd);
    }
    expect(Buffer.concat(written)).toEqual(bytes);
  });

  test("fails instead of dropping bytes when a write takes none", async () => {
    await writeFile(join(root, "source.bin"), "some bytes");
    const fd = openSync(join(root, "source.bin"), "r");
    try {
      const copy = copyOpenedFile(fd, { write: async (buffer: Buffer) => ({ bytesWritten: 0, buffer }) } as never);
      await expect(copy).rejects.toThrow("copy made no progress");
    } finally {
      closeSync(fd);
    }
  });
});

describe("walkSingleLinkTree", () => {
  test("opens each entry by its own name: a backslash is part of the name, never a separator", async () => {
    const tree = join(root, "tree");
    await mkdir(join(tree, "a"), { recursive: true });
    await writeFile(join(tree, "a", "b"), "the a folder's b");
    await writeFile(join(tree, "a\\b"), "the file named a\\b");
    await writeFile(join(tree, "x\\"), "the file named x\\");
    await writeFile(join(tree, "a\\..\\b"), "the file named a\\..\\b");

    expect(await walkedFiles(tree)).toEqual({
      "a/b": "the a folder's b",
      "a\\b": "the file named a\\b",
      "x\\": "the file named x\\",
      "a\\..\\b": "the file named a\\..\\b",
    });
  });

  test("leaves out a unix socket and keeps walking", async () => {
    const tree = join(root, "tree");
    await mkdir(tree);
    await writeFile(join(tree, "notes.txt"), "notes");
    const socket = await listenOnSocket(join(tree, "agent.sock"));
    try {
      expect(await walkedFiles(tree)).toEqual({ "notes.txt": "notes" });
    } finally {
      await new Promise((done) => socket.close(done));
    }
  });

  test("holds a descriptor per level, not per sibling folder: a wide, deep tree walks and copies under 64 descriptors", async () => {
    const tree = join(root, "tree");
    let expectedFiles = 0;
    let level = tree;
    for (let depth = 0; depth < 24; depth += 1) {
      for (let sibling = 0; sibling < 80; sibling += 1)
        await mkdir(join(level, `empty-${sibling}`), { recursive: true });
      await writeFile(join(level, "page.html"), `<p>${depth}</p>`);
      expectedFiles += 1;
      level = join(level, "deeper");
    }
    const archived = join(root, "archived");
    await mkdir(archived);
    await writeFile(join(archived, "index.html"), "<!doctype html>");
    for (let i = 0; i < ARCHIVE_MAX_FILES; i += 1) await mkdir(join(archived, `empty-${i}`));
    const script = join(root, "low-descriptor-limit.ts");
    await writeFile(
      script,
      `
import { readdir } from "node:fs/promises";
import { copyTaskWorkspace } from ${JSON.stringify(join(WORKER_ROOT, "src/agent/duplicate-task.ts"))};
import { buildArtifactFolderArchive } from ${JSON.stringify(join(WORKER_ROOT, "src/api/routes/artifact-archive.ts"))};
const [tree, copy, archiveRoot] = process.argv.slice(2);
await copyTaskWorkspace(tree, copy);
const copied = (await readdir(copy, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).length;
const archive = await buildArtifactFolderArchive(archiveRoot, "archived");
console.log(JSON.stringify({ copied, archive: archive.kind }));
`,
    );

    const child = Bun.spawn(
      ["sh", "-c", 'ulimit -n 64 && exec "$0" "$@"', process.execPath, script, tree, join(root, "copy"), root],
      { env: { PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout.trim())).toEqual({ copied: expectedFiles, archive: "too_large" });
    expect(await readFile(join(root, "copy", "deeper", "deeper", "page.html"), "utf8")).toBe("<p>2</p>");
  }, 60_000);
});

describe("walkSingleLinkTree depth bound", () => {
  test("refuses a chain deeper than the bound before running out of descriptors, and still walks 30 levels", async () => {
    const chainOf = async (top: string, depth: number) => {
      let level = top;
      for (let i = 0; i < depth; i += 1) level = join(level, `l${i}`);
      await mkdir(level, { recursive: true });
      await writeFile(join(level, "leaf.txt"), `${depth} down`);
    };
    await chainOf(join(root, "legit"), 30);
    await chainOf(join(root, "chain"), 80);
    await chainOf(join(root, "archived"), 80);
    await writeFile(join(root, "archived", "index.html"), "<!doctype html>");
    const script = join(root, "deep-chain.ts");
    await writeFile(
      script,
      `
import { readdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { copyTaskWorkspace } from ${JSON.stringify(join(WORKER_ROOT, "src/agent/duplicate-task.ts"))};
import { buildArtifactFolderArchive } from ${JSON.stringify(join(WORKER_ROOT, "src/api/routes/artifact-archive.ts"))};
const [root] = process.argv.slice(2);
const openFds = () => readdirSync("/proc/self/fd").length;
await copyTaskWorkspace(root + "/legit", root + "/legit-copy");
const legit = (await readdir(root + "/legit-copy", { recursive: true })).filter((p) => p.endsWith("leaf.txt")).length;
const baseline = openFds();
const refusal = await copyTaskWorkspace(root + "/chain", root + "/chain-copy").then(
  () => null,
  (error) => ({ name: error.name, code: error.code, statusCode: error.statusCode }),
);
const archive = await buildArtifactFolderArchive(root, "archived");
console.log(JSON.stringify({ legit, refusal, archive, fdsBack: openFds() === baseline }));
`,
    );

    const child = Bun.spawn(["sh", "-c", 'ulimit -n 64 && exec "$0" "$@"', process.execPath, script, root], {
      env: { PATH: process.env.PATH ?? "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout.trim())).toEqual({
      legit: 1,
      refusal: { name: "WorkspaceTreeTooDeepError", code: "WORKSPACE_TREE_TOO_DEEP", statusCode: 413 },
      archive: { kind: "too_large", message: new WorkspaceTreeTooDeepError(CHAT_CONTEXT_CLEANUP_MAX_DEPTH).message },
      fdsBack: true,
    });
  }, 60_000);
});

function listenOnSocket(path: string): Promise<Server> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(path, () => done(server));
  });
}
