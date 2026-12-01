import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_TREE_SHARE_SCRIPT } from "@/runtime/project-tree-share-script.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

// The walker runs only on Linux (project VMs and the Linux worker image): `O_NOFOLLOW` on a
// socket, the open-file limits and the mount layout it relies on are Linux semantics.
describe.skipIf(process.platform !== "linux")("project tree share walk", () => {
  test("shares the tree through fds and never changes a symlink's target", async () => {
    const base = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "host-share-walk-"));
    tempDirs.push(base);
    const tree = join(base, "tree");
    await mkdir(join(tree, "sub"), { recursive: true });
    await writeFile(join(tree, "sub", "a.txt"), "a", { mode: 0o600 });
    await writeFile(join(tree, "run.sh"), "x", { mode: 0o700 });
    const outside = join(base, "outside.txt");
    await writeFile(outside, "secret", { mode: 0o600 });
    await symlink(outside, join(tree, "link"));
    await symlink(base, join(tree, "dirlink"));
    expect(PROJECT_TREE_SHARE_SCRIPT).not.toContain("'");
    const baseModeBefore = (await stat(base)).mode;
    const gid = process.getgid?.() ?? 0;
    const walk = Bun.spawnSync(["python3", "-I", "-S", "-c", PROJECT_TREE_SHARE_SCRIPT, tree, String(gid)], {
      stderr: "pipe",
    });
    expect(walk.stderr.toString()).toBe("");
    expect(walk.exitCode).toBe(0);
    expect((await stat(join(tree, "sub", "a.txt"))).mode & 0o777).toBe(0o660);
    expect((await stat(join(tree, "run.sh"))).mode & 0o777).toBe(0o770);
    expect((await stat(join(tree, "sub"))).mode & 0o2070).toBe(0o2070);
    expect((await stat(outside)).mode & 0o777).toBe(0o600);
    expect((await stat(base)).mode).toBe(baseModeBefore);
  });

  // A file or folder the walk cannot open must fail the walk (and so the preparation that
  // runs it), never be skipped while the boot is marked shared.
  test.each([
    ["a file", "boom.txt"],
    ["a folder", "boom"],
  ])("an unexpected error opening %s ends the walk with an error", async (_kind, name) => {
    const base = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "share-walk-error-"));
    tempDirs.push(base);
    const tree = join(base, "tree");
    await mkdir(join(tree, "boom"), { recursive: true });
    await writeFile(join(tree, "boom.txt"), "x", { mode: 0o600 });
    // Fail every open of `name` with EIO, as a bad disk would; then run the walker unchanged.
    const inject = [
      "import errno, os, sys",
      "real_open = os.open",
      `def failing_open(path, *args, **kwargs):`,
      `    if path == ${JSON.stringify(name)}: raise OSError(errno.EIO, "injected", path)`,
      "    return real_open(path, *args, **kwargs)",
      "os.open = failing_open",
      "exec(sys.argv.pop(1))",
    ].join("\n");
    const gid = process.getgid?.() ?? 0;
    const walk = Bun.spawnSync(["python3", "-I", "-S", "-c", inject, PROJECT_TREE_SHARE_SCRIPT, tree, String(gid)], {
      stderr: "pipe",
    });
    expect(walk.exitCode).not.toBe(0);
    expect(walk.stderr.toString()).toContain("injected");
  });

  test("a tree deeper than Python's recursion limit is still shared to its leaf", async () => {
    const base = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "share-walk-deep-"));
    // `rm -rf`, not fs.rm: the leaf's path is longer than PATH_MAX.
    try {
      const tree = join(base, "tree");
      await mkdir(tree);
      // 1100 nested folders, built by fd: one `mkdir -p` an agent could run.
      const deep = [
        "import os, sys",
        "fd = os.open(sys.argv[1], os.O_RDONLY)",
        "for _ in range(1100):",
        "    os.mkdir('d', 0o700, dir_fd=fd); nfd = os.open('d', os.O_RDONLY, dir_fd=fd); os.close(fd); fd = nfd",
        "os.close(os.open('leaf', os.O_CREAT | os.O_WRONLY, 0o600, dir_fd=fd))",
        "",
      ].join("\n");
      expect(Bun.spawnSync(["python3", "-c", deep, tree]).exitCode).toBe(0);
      const gid = process.getgid?.() ?? 0;
      // Under a soft open-file limit below the depth: passes only because the walker raises it.
      const walk = Bun.spawnSync(
        [
          "bash",
          "-c",
          'ulimit -Sn 1024 && exec python3 -I -S -c "$0" "$@"',
          PROJECT_TREE_SHARE_SCRIPT,
          tree,
          String(gid),
        ],
        { stderr: "pipe" },
      );
      expect(walk.stderr.toString()).toBe("");
      expect(walk.exitCode).toBe(0);
      const leafMode = [
        "import os, sys",
        "fd = os.open(sys.argv[1], os.O_RDONLY)",
        "for _ in range(1100):",
        "    nfd = os.open('d', os.O_RDONLY, dir_fd=fd); os.close(fd); fd = nfd",
        "print(oct(os.stat('leaf', dir_fd=fd).st_mode & 0o7777), oct(os.fstat(fd).st_mode & 0o7777))",
        "",
      ].join("\n");
      expect(Bun.spawnSync(["python3", "-c", leafMode, tree]).stdout.toString().trim()).toBe("0o660 0o2770");
    } finally {
      Bun.spawnSync(["rm", "-rf", base]);
    }
  });

  test("a fifo joins the project group", async () => {
    const base = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "share-walk-fifo-"));
    tempDirs.push(base);
    const tree = join(base, "tree");
    await mkdir(tree);
    expect(Bun.spawnSync(["mkfifo", join(tree, "pipe")]).exitCode).toBe(0);
    const groups = Bun.spawnSync(["id", "-G"]).stdout.toString().trim().split(/\s+/).map(Number);
    const other = groups.find((group) => group !== (process.getgid?.() ?? 0));
    if (other === undefined) return; // the runner belongs to one group only: nothing to regroup to
    const walk = Bun.spawnSync(["python3", "-I", "-S", "-c", PROJECT_TREE_SHARE_SCRIPT, tree, String(other)], {
      stderr: "pipe",
    });
    expect(walk.stderr.toString()).toBe("");
    expect(walk.exitCode).toBe(0);
    expect((await stat(join(tree, "pipe"))).gid).toBe(other);
  });

  test("a socket in the tree is passed over, not an error", async () => {
    const base = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "share-walk-socket-"));
    tempDirs.push(base);
    const tree = join(base, "tree");
    await mkdir(tree);
    const server = Bun.listen({ unix: join(tree, "dev.sock"), socket: { data() {} } });
    try {
      const gid = process.getgid?.() ?? 0;
      const walk = Bun.spawnSync(["python3", "-I", "-S", "-c", PROJECT_TREE_SHARE_SCRIPT, tree, String(gid)], {
        stderr: "pipe",
      });
      expect(walk.stderr.toString()).toBe("");
      expect(walk.exitCode).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});
