import { describe, expect, test } from "bun:test";
import { compileWorkspaceIgnoreEntries } from "@/agent/workspace-ignore-rules.ts";
import { PROJECT_COMPUTER_BUSY_MESSAGE } from "@/project-files/drive-write-through.ts";
import { WorkerError } from "@/shared/errors.ts";
import {
  DrainInProgressError,
  DriveBusyError,
  isProjectVmRestartRefusal,
  isUnderLinkedFolder,
  PathRefusedError,
  PROJECT_DRIVE_ERROR_CODES,
  PROJECT_DRIVE_LEASE_REASONS,
  type ProjectDriveAccess,
  type ProjectDriveLease,
  parseProjectDrivePath,
  VmUnavailableError,
} from "../project-drive-access.ts";
import { ProjectVmSessionLimitError } from "../project-vm-errors.ts";
import { createFakeProjectDriveAccess } from "./fake-project-drive-access.ts";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const bytes = (text: string) => new TextEncoder().encode(text);

describe("project Drive access contract", () => {
  test("pins the lease reasons and error codes", () => {
    expect(Object.values(PROJECT_DRIVE_LEASE_REASONS)).toEqual([
      "turn",
      "files_write",
      "mirror_refresh",
      "keychain_policy",
      "file_read",
    ]);
    expect(PROJECT_DRIVE_ERROR_CODES).toEqual({
      DrainInProgress: "PROJECT_DRIVE_DRAIN_IN_PROGRESS",
      VmUnavailable: "PROJECT_DRIVE_VM_UNAVAILABLE",
      PathRefused: "PROJECT_DRIVE_PATH_REFUSED",
      Busy: "PROJECT_DRIVE_BUSY",
    });
    expect(new DriveBusyError().code).toBe("PROJECT_DRIVE_BUSY");
    expect(new DrainInProgressError().code).toBe("PROJECT_DRIVE_DRAIN_IN_PROGRESS");
    // A busy lock pool raises it too, and an app start shows its message as it is.
    expect(new DrainInProgressError().message).toBe("PROJECT_DRIVE_DRAIN_IN_PROGRESS: the project VM is busy");
    expect(new VmUnavailableError().code).toBe("PROJECT_DRIVE_VM_UNAVAILABLE");
    expect(new PathRefusedError("studio").code).toBe("PROJECT_DRIVE_PATH_REFUSED");
  });

  test("pins the lease and access members", () => {
    const leaseMembers: Array<keyof ProjectDriveLease> = [
      "projectId",
      "reason",
      "driveId",
      "driveRoot",
      "woke",
      "runAsApp",
      "writeFile",
      "readFile",
      "rename",
      "makeDirectory",
      "remove",
      "scan",
      "release",
    ];
    const accessMembers: Array<keyof ProjectDriveAccess> = [
      "open",
      "readBootstrappedDriveId",
      "writeBootstrappedDriveId",
    ];
    expect(leaseMembers).toHaveLength(13);
    expect(accessMembers).toHaveLength(3);
  });

  test("accepts only normalized project-relative paths outside .studio", () => {
    expect(parseProjectDrivePath("src/app.ts")).toBe("src/app.ts");
    expect(parseProjectDrivePath(".studiox/a")).toBe(".studiox/a");
    const refused = (path: string) => {
      try {
        parseProjectDrivePath(path);
      } catch (error) {
        return error instanceof PathRefusedError ? error.reason : "other";
      }
      return "accepted";
    };
    expect(refused("")).toBe("invalid");
    expect(refused("a\0b")).toBe("invalid");
    expect(refused("a//b")).toBe("invalid");
    expect(refused("./a")).toBe("invalid");
    expect(refused("a/")).toBe("invalid");
    expect(refused("/etc/passwd")).toBe("outside_root");
    expect(refused("../x")).toBe("outside_root");
    expect(refused("a/../../x")).toBe("outside_root");
    expect(refused(".studio")).toBe("studio");
    expect(refused(".studio/preview")).toBe("studio");
  });
});

describe("isProjectVmRestartRefusal", () => {
  const restartingFilesWrite = () =>
    new WorkerError(PROJECT_COMPUTER_BUSY_MESSAGE, PROJECT_DRIVE_ERROR_CODES.DrainInProgress, 503);

  test("admits the typed refusal and the Files-write 503 it is translated into, bare or wrapped", () => {
    expect(isProjectVmRestartRefusal(new DrainInProgressError())).toBe(true);
    // Production 2026-11-02: a turn's attachment copy reached the VM through the Files write
    // boundary, which re-throws the refusal as this 503; three of them ended the chat.
    expect(isProjectVmRestartRefusal(restartingFilesWrite())).toBe(true);
    expect(isProjectVmRestartRefusal(new Error("setup failed", { cause: restartingFilesWrite() }))).toBe(true);
    expect(isProjectVmRestartRefusal(new Error("setup failed", { cause: new DrainInProgressError() }))).toBe(true);
  });

  test("refuses every other Drive refusal, a session-limit stop and look-alike prose", () => {
    expect(isProjectVmRestartRefusal(new DriveBusyError())).toBe(false);
    expect(isProjectVmRestartRefusal(new VmUnavailableError())).toBe(false);
    expect(isProjectVmRestartRefusal(new WorkerError("busy", PROJECT_DRIVE_ERROR_CODES.Busy, 503))).toBe(false);
    expect(
      isProjectVmRestartRefusal(new WorkerError("unavailable", PROJECT_DRIVE_ERROR_CODES.VmUnavailable, 503)),
    ).toBe(false);
    // The turn already ran on the VM; it saved and stopped, so it is not a refusal to start.
    expect(isProjectVmRestartRefusal(new ProjectVmSessionLimitError())).toBe(false);
    expect(isProjectVmRestartRefusal(new Error("This project's computer is restarting. Try again in a minute."))).toBe(
      false,
    );
    expect(isProjectVmRestartRefusal(new Error(PROJECT_COMPUTER_BUSY_MESSAGE))).toBe(false);
    expect(isProjectVmRestartRefusal({ code: PROJECT_DRIVE_ERROR_CODES.DrainInProgress })).toBe(false);
    expect(isProjectVmRestartRefusal(null)).toBe(false);
  });

  test("terminates on a cause cycle", () => {
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    (a as { cause?: unknown }).cause = b;
    expect(isProjectVmRestartRefusal(a)).toBe(false);
  });
});

describe("in-memory project Drive fake", () => {
  test("keeps the add-only, no-replace and non-recursive semantics", async () => {
    const fake = createFakeProjectDriveAccess({ driveId: "drive_1" });
    const lease = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.MirrorRefresh });
    expect(lease.woke).toBe(true);
    expect(lease.driveId).toBe("drive_1");
    expect(await lease.writeFile("a/b.txt", bytes("one"))).toBe("written");
    expect(await lease.writeFile("a/b.txt", bytes("two"), { exclusive: true })).toBe("exists");
    expect(new TextDecoder().decode((await lease.readFile("a/b.txt", { maxBytes: 10 })) ?? undefined)).toBe("one");
    await lease.writeFile("c.txt", bytes("c"));
    expect(await lease.rename("c.txt", "a/b.txt", { noReplace: true })).toBe("exists");
    expect(await lease.rename("missing", "x")).toBe("absent");
    expect(await lease.remove("a")).toBe("not_empty");
    expect(await lease.remove("a/b.txt")).toBe("removed");
    expect(await lease.remove("a")).toBe("removed");
    await lease.release();
    await lease.release();
    expect(fake.state.openLeases).toBe(0);
    await expect(lease.writeFile("z", bytes("z"))).rejects.toThrow("after release");
  });

  test("refuses .studio, escapes and paths through a symlink", async () => {
    const fake = createFakeProjectDriveAccess();
    fake.plantSymlink(PROJECT, "link");
    const lease = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await expect(lease.writeFile(".studio/preview", bytes("x"))).rejects.toBeInstanceOf(PathRefusedError);
    await expect(lease.writeFile("../escape", bytes("x"))).rejects.toBeInstanceOf(PathRefusedError);
    await expect(lease.writeFile("link/auth.json", bytes("x"))).rejects.toThrow("symlink");
    await expect(lease.rename("link", "moved")).rejects.toThrow("symlink");
    expect(fake.paths(PROJECT)).toEqual(["link"]);
  });

  test("scans with ignore rules, caps and a hash ceiling", async () => {
    const fake = createFakeProjectDriveAccess();
    const lease = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.MirrorRefresh });
    await lease.writeFile("node_modules/x/index.js", bytes("x"));
    await lease.writeFile("src/a.ts", bytes("a"));
    await lease.writeFile("big.bin", bytes("0123456789"));
    const { rules: ignore } = compileWorkspaceIgnoreEntries(["node_modules/"], []);
    const full = await lease.scan({ ignore, maxEntries: 100, maxDirectories: 100, hashMaxBytes: 4 });
    expect(full.complete).toBe(true);
    expect(full.entries.map((entry) => entry.path)).toEqual(["big.bin", "src", "src/a.ts"]);
    expect(full.entries.find((entry) => entry.path === "big.bin")?.sha256).toBeNull();
    expect(full.entries.find((entry) => entry.path === "src/a.ts")?.sha256).toHaveLength(64);
    const capped = await lease.scan({ ignore, maxEntries: 1, maxDirectories: 100, hashMaxBytes: 4 });
    expect(capped.complete).toBe(false);
    const scoped = await lease.scan({ paths: ["src"], ignore, maxEntries: 100, maxDirectories: 100, hashMaxBytes: 4 });
    expect(scoped.entries.map((entry) => entry.path)).toEqual(["src", "src/a.ts"]);
  });

  test("reports drain, unavailability, wake and the bootstrapped Drive id", async () => {
    const fake = createFakeProjectDriveAccess();
    fake.state.draining = true;
    await expect(
      fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite }),
    ).rejects.toBeInstanceOf(DrainInProgressError);
    fake.state.draining = false;
    fake.state.unavailable = true;
    await expect(
      fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.Turn }),
    ).rejects.toBeInstanceOf(VmUnavailableError);
    fake.state.unavailable = false;
    const first = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
    const second = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
    expect([first.woke, second.woke]).toEqual([true, false]);
    await first.runAsApp({ cmd: "/usr/bin/true", args: [] });
    expect(fake.state.commands).toHaveLength(1);
    expect(await fake.access.readBootstrappedDriveId(PROJECT)).toBeNull();
    await fake.access.writeBootstrappedDriveId(PROJECT, first.driveId);
    expect(await fake.access.readBootstrappedDriveId(PROJECT)).toBe(first.driveId);
  });
});

describe("isUnderLinkedFolder", () => {
  test("protects the linked folder and everything below it, never a sibling that shares its prefix", () => {
    const linked = [".agents/skills/qa"];
    expect(isUnderLinkedFolder(".agents/skills/qa", linked)).toBe(true);
    expect(isUnderLinkedFolder(".agents/skills/qa/SKILL.md", linked)).toBe(true);
    expect(isUnderLinkedFolder(".agents/skills/qa-extra/SKILL.md", linked)).toBe(false);
    expect(isUnderLinkedFolder(".agents/skills", linked)).toBe(false);
    expect(isUnderLinkedFolder("a.txt", undefined)).toBe(false);
  });

  test("matches regardless of case, so a Files row spelled differently is still protected", () => {
    expect(isUnderLinkedFolder("Assets/Logo.png", ["assets"])).toBe(true);
  });
});
