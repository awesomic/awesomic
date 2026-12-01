import { createHash } from "node:crypto";
import { isIgnoredWorkspacePath } from "@/agent/workspace.ts";
import {
  DrainInProgressError,
  DriveBusyError,
  PathRefusedError,
  PROJECT_DRIVE_INLINE_READ_MAX_BYTES,
  type ProjectDriveAccess,
  type ProjectDriveCommandInput,
  type ProjectDriveCommandResult,
  type ProjectDriveEntry,
  type ProjectDriveLease,
  type ProjectDriveOpenInput,
  parseProjectDrivePath,
  VmUnavailableError,
} from "../project-drive-access.ts";

interface FakeNode {
  kind: "file" | "directory" | "symlink";
  /** A symlink pointing at a folder: the scan names it in `linkedFolders`. */
  linksFolder?: boolean;
  bytes?: Uint8Array;
  mtimeMs: number;
  /** The uid that wrote it (`state.writerUid` at the write); unset reads as an unknown owner. */
  ownerUid?: number;
}

/**
 * In-memory `ProjectDriveAccess` for unit tests of the mirror refresh, the
 * bootstrap and the write-through. One Drive per project. It keeps the safety
 * contract: every path goes through `parseProjectDrivePath`, and any operation
 * whose path crosses a planted symlink throws `PathRefusedError("symlink")`.
 */
/** `bootstrapped`: every project reads as already bootstrapped onto this Drive (a Drive write, not a store write). */
export function createFakeProjectDriveAccess(
  options: { driveId?: string; driveRoot?: string; bootstrapped?: boolean } = {},
) {
  const driveId = options.driveId ?? "drive_fake";
  const driveRoot = options.driveRoot ?? "/vercel/sandbox/artifacts/projects/fake";
  const drives = new Map<string, Map<string, FakeNode>>();
  const bootstrapped = new Map<string, string>();
  const awake = new Set<string>();
  const state = {
    draining: false,
    unavailable: false,
    /** Every open slot stays taken past the caller's slot wait. */
    busy: false,
    openInputs: [] as ProjectDriveOpenInput[],
    openLeases: 0,
    commands: [] as Array<{ projectId: string; input: ProjectDriveCommandInput }>,
    runAsApp: async (_input: ProjectDriveCommandInput): Promise<ProjectDriveCommandResult> => ({
      exitCode: 0,
      stdout: "",
      stderr: "",
    }),
    clock: 1,
    /** The uid every write is owned by (a chat's own uid); undefined lists no owner. */
    writerUid: undefined as number | undefined,
    /** Paths of every `readFiles` and `readFile` call, one array per VM read. */
    readBatches: [] as string[][],
    /** Test seam run inside every `readFiles` and `readFile` call (a slow VM). */
    beforeReadFiles: async (): Promise<void> => {},
    /** Test seam run before every `writeFile` lands its bytes (a slow VM). */
    beforeWriteFile: async (_path: string): Promise<void> => {},
    /** Test seam run before every `rename` (a VM that times out). */
    beforeRename: async (_from: string, _to: string): Promise<void> => {},
    /** Test seam run before every `scan`, with its roots (a slow VM). */
    beforeScan: async (_paths: readonly string[] | undefined): Promise<void> => {},
  };

  function drive(projectId: string): Map<string, FakeNode> {
    let nodes = drives.get(projectId);
    if (!nodes) {
      nodes = new Map();
      drives.set(projectId, nodes);
    }
    return nodes;
  }

  /** Validate, then refuse a path whose own entry or any parent is a symlink. */
  function checked(nodes: Map<string, FakeNode>, path: string): string {
    const parsed = parseProjectDrivePath(path);
    const segments = parsed.split("/");
    for (let i = 1; i <= segments.length; i++) {
      if (nodes.get(segments.slice(0, i).join("/"))?.kind === "symlink") throw new PathRefusedError("symlink");
    }
    return parsed;
  }

  function ensureParents(nodes: Map<string, FakeNode>, path: string): void {
    const segments = path.split("/");
    for (let i = 1; i < segments.length; i++) {
      const parent = segments.slice(0, i).join("/");
      const node = nodes.get(parent);
      if (node && node.kind !== "directory") throw new PathRefusedError("invalid");
      if (!node) nodes.set(parent, { kind: "directory", mtimeMs: state.clock++ });
    }
  }

  const isUnder = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

  function lease(projectId: string, input: ProjectDriveOpenInput, woke: boolean): ProjectDriveLease {
    const nodes = drive(projectId);
    let released = false;
    const live = () => {
      if (released) throw new Error("fake project Drive lease used after release");
    };
    return {
      projectId,
      reason: input.reason,
      driveId,
      driveRoot,
      tempRoot: "/vercel/sandbox/artifacts/.app-temp/fake",
      woke,
      async runAsApp(command) {
        live();
        if (command.cwd !== undefined) checked(nodes, command.cwd);
        state.commands.push({ projectId, input: command });
        return state.runAsApp(command);
      },
      async writeFile(path, bytes, writeOptions) {
        live();
        await state.beforeWriteFile(path);
        const target = checked(nodes, path);
        const existing = nodes.get(target);
        if (existing?.kind === "directory") throw new PathRefusedError("invalid");
        if (existing && writeOptions?.exclusive) return "exists";
        ensureParents(nodes, target);
        nodes.set(target, {
          kind: "file",
          bytes: new Uint8Array(bytes),
          mtimeMs: state.clock++,
          ...(state.writerUid === undefined ? {} : { ownerUid: state.writerUid }),
        });
        return "written";
      },
      async readFile(path, readOptions) {
        live();
        state.readBatches.push([path]);
        await state.beforeReadFiles();
        const node = nodes.get(checked(nodes, path));
        if (!node || node.kind !== "file" || !node.bytes) return null;
        if (node.bytes.length > readOptions.maxBytes) throw new Error("fake project Drive file is over maxBytes");
        return new Uint8Array(node.bytes);
      },
      async readFiles(files) {
        live();
        state.readBatches.push(files.map(({ path }) => path));
        await state.beforeReadFiles();
        return new Map(
          files.map(({ path, maxBytes }) => {
            const node = nodes.get(checked(nodes, path));
            // As on the VM: a batch never carries a file over the inline bound.
            const bound = Math.min(maxBytes, PROJECT_DRIVE_INLINE_READ_MAX_BYTES);
            const bytes = node?.kind === "file" && node.bytes && node.bytes.length <= bound ? node.bytes : null;
            return [path, bytes ? new Uint8Array(bytes) : null] as const;
          }),
        );
      },
      async rename(from, to, renameOptions) {
        live();
        await state.beforeRename(from, to);
        const source = checked(nodes, from);
        const target = checked(nodes, to);
        if (!nodes.has(source)) return "absent";
        if (isUnder(target, source)) throw new PathRefusedError("invalid");
        if (nodes.has(target) && renameOptions?.noReplace) return "exists";
        ensureParents(nodes, target);
        for (const [path, node] of [...nodes]) {
          if (!isUnder(path, source)) continue;
          nodes.delete(path);
          nodes.set(target + path.slice(source.length), node);
        }
        return "renamed";
      },
      async replaceIfUnchanged(from, to, sha256) {
        live();
        await state.beforeRename(from, to);
        const source = checked(nodes, from);
        const target = checked(nodes, to);
        const moving = nodes.get(source);
        if (!moving) return "absent";
        const current = nodes.get(target);
        if (!current) return "absent_target";
        const held =
          current?.kind === "file" && current.bytes ? createHash("sha256").update(current.bytes).digest("hex") : null;
        if (held !== sha256) return "changed";
        nodes.delete(source);
        nodes.set(target, moving);
        return "renamed";
      },
      async makeDirectory(path) {
        live();
        const target = checked(nodes, path);
        const existing = nodes.get(target);
        if (existing && existing.kind !== "directory") throw new PathRefusedError("invalid");
        ensureParents(nodes, target);
        if (!existing) nodes.set(target, { kind: "directory", mtimeMs: state.clock++ });
      },
      async remove(path) {
        live();
        const target = checked(nodes, path);
        const node = nodes.get(target);
        if (!node) return "absent";
        if (node.kind === "directory" && [...nodes.keys()].some((p) => p !== target && isUnder(p, target))) {
          return "not_empty";
        }
        nodes.delete(target);
        return "removed";
      },
      async scan(scanInput) {
        live();
        await state.beforeScan(scanInput.paths);
        const roots = scanInput.paths?.map((path) => checked(nodes, path));
        const entries: ProjectDriveEntry[] = [];
        let directories = 0;
        // The in-VM scan's `full()`: checked before the first root and before
        // every entry, so `maxDirectories: 0` returns nothing, even for a file.
        const full = () => entries.length >= scanInput.maxEntries || directories >= scanInput.maxDirectories;
        if (full()) return { entries, complete: false, capped: true };
        let complete = true;
        let capped = false;
        const linkedFolders: string[] = [];
        for (const [path, node] of [...nodes].sort(([a], [b]) => a.localeCompare(b))) {
          if (roots && !roots.some((root) => isUnder(path, root))) continue;
          const segments = path.split("/");
          const ignored = segments.some((_, i) =>
            isIgnoredWorkspacePath(
              segments.slice(0, i + 1).join("/"),
              scanInput.ignore,
              i < segments.length - 1 || node.kind !== "file",
            ),
          );
          if (ignored) continue;
          if (node.kind === "symlink") {
            if (node.linksFolder) linkedFolders.push(path);
            continue;
          }
          if (full()) {
            complete = false;
            capped = true;
            break;
          }
          if (node.kind === "directory") directories++;
          const size = node.bytes?.length ?? 0;
          entries.push({
            path,
            kind: node.kind,
            size,
            mtimeMs: node.mtimeMs,
            ctimeMs: node.mtimeMs,
            sha256:
              node.kind === "file" && size <= scanInput.hashMaxBytes
                ? createHash("sha256")
                    .update(node.bytes ?? new Uint8Array())
                    .digest("hex")
                : null,
            ...(node.ownerUid === undefined ? {} : { ownerUid: node.ownerUid }),
          });
        }
        return { entries, complete, capped, linkedFolders };
      },
      async release() {
        if (released) return;
        released = true;
        state.openLeases--;
      },
    };
  }

  const access: ProjectDriveAccess = {
    async open(input) {
      state.openInputs.push(input);
      if (state.draining) throw new DrainInProgressError();
      if (state.busy) throw new DriveBusyError();
      if (state.unavailable) throw new VmUnavailableError();
      const woke = !awake.has(input.projectId);
      awake.add(input.projectId);
      state.openLeases++;
      return lease(input.projectId, input, woke);
    },
    async readBootstrappedDriveId(projectId) {
      return bootstrapped.get(projectId) ?? (options.bootstrapped ? driveId : null);
    },
    async writeBootstrappedDriveId(projectId, id) {
      bootstrapped.set(projectId, id);
    },
  };

  return {
    access,
    state,
    /** Plant a symlink; any later operation through it is refused. A `linksFolder` one is named by the scan. */
    plantSymlink(projectId: string, path: string, options: { linksFolder?: boolean } = {}): void {
      drive(projectId).set(path, { kind: "symlink", mtimeMs: state.clock++, ...options });
    },
    /** Raw view of one file's bytes, for assertions. */
    fileBytes(projectId: string, path: string): Uint8Array | null {
      return drive(projectId).get(path)?.bytes ?? null;
    },
    /** Every path on the Drive, sorted. */
    paths(projectId: string): string[] {
      return [...drive(projectId).keys()].sort();
    },
    /** Simulate the VM going to sleep: the next open reports `woke`. */
    sleep(projectId: string): void {
      awake.delete(projectId);
    },
  };
}

export type FakeProjectDriveAccess = ReturnType<typeof createFakeProjectDriveAccess>;
