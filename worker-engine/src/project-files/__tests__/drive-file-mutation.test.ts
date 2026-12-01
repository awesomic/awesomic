import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import type { PreparedProjectFileMutation } from "../agent-project-file-organize.ts";
import { mutateProjectFileOnDrive } from "../drive-file-mutation.ts";
import { configureDriveWriteThrough, type FilesDriveWrite, openFilesWrite } from "../drive-write-through.ts";

const PROJECT = "55555555-6666-4777-8888-999999999999";
const BYTES = new TextEncoder().encode("hello");
const SHA = createHash("sha256").update(BYTES).digest("hex");

const target: PreparedProjectFileMutation = {
  fileId: "88888888-9999-4aaa-8bbb-cccccccccccc",
  name: "a.txt",
  sizeBytes: BYTES.byteLength,
  sha256: SHA,
  currentVersion: 1,
  parentFolderId: null,
  workspacePath: "docs/a.txt",
  deletedAt: null,
  storagePath: "teams/t/projects/p/files/f/v1.txt",
  mimeType: "text/plain",
  purgeStartedAt: null,
};

function setup() {
  const fake = createFakeProjectDriveAccess({ bootstrapped: true });
  let lease: FilesDriveWrite["lease"] | null = null;
  // The VM pulls stored bytes with the fetch script; the fake writes them at its output path (`$1`).
  fake.state.runAsApp = async (command) => {
    const out = command.args[3];
    if (!out || !lease) throw new Error("no target");
    await lease.writeFile(out, BYTES);
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  configureDriveWriteThrough({
    access: fake.access,
    isProjectOnDrive: async () => true,
    holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
    refreshMirror: async () => undefined,
    proxyOrigin: "https://worker.somic.test",
  });
  return {
    fake,
    async open() {
      const drive = (await openFilesWrite(PROJECT)).drive;
      if (!drive) throw new Error("expected a Drive write");
      lease = drive.lease;
      return drive;
    },
  };
}

afterEach(() => configureDriveWriteThrough(null));

describe("agent file delete and restore on the Drive", () => {
  test("delete checks the inspected bytes, removes the path, proves it, and compensation brings it back", async () => {
    const { fake, open } = setup();
    await using drive = await open();
    await drive.apply([{ kind: "write", path: "docs/a.txt", bytes: BYTES }]);
    const execution = await mutateProjectFileOnDrive(drive, "delete", target);
    expect(fake.paths(PROJECT)).toEqual(["docs"]);
    expect(execution.filesystemProof).toEqual({
      kind: "workspace_deleted",
      afterState: "absent",
      workspacePath: "docs/a.txt",
      sizeBytes: BYTES.byteLength,
      sha256: SHA,
      attestedBy: "drive",
    });
    await execution.compensate();
    expect(fake.fileBytes(PROJECT, "docs/a.txt")).toEqual(BYTES);
  });

  test("delete refuses a Drive file that changed since it was inspected", async () => {
    const { fake, open } = setup();
    await using drive = await open();
    await drive.apply([{ kind: "write", path: "docs/a.txt", bytes: new TextEncoder().encode("HELLO") }]);
    await expect(mutateProjectFileOnDrive(drive, "delete", target)).rejects.toThrow("changed after it was inspected");
    expect(fake.paths(PROJECT)).toContain("docs/a.txt");
  });

  test("delete of a file already gone from the Drive removes only the row", async () => {
    const { fake, open } = setup();
    await using drive = await open();
    const execution = await mutateProjectFileOnDrive(drive, "delete", target);
    expect(execution.filesystemProof).toMatchObject({ kind: "workspace_deleted", afterState: "absent" });
    expect(fake.paths(PROJECT)).not.toContain("docs/a.txt");
    // A failed commit must not bring back a file the Drive no longer had.
    await execution.compensate();
    expect(fake.paths(PROJECT)).not.toContain("docs/a.txt");
  });

  test("delete of a path the project ignores keeps the Drive's own file and never compensates over it", async () => {
    const { fake, open } = setup();
    await using drive = await open();
    const rebuilt = new TextEncoder().encode("rebuilt since it was saved");
    await drive.apply([
      { kind: "write", path: "somic.runtime.json", bytes: new TextEncoder().encode('{"ignore":["docs/"]}') },
      { kind: "write", path: "docs/a.txt", bytes: rebuilt },
    ]);
    const execution = await mutateProjectFileOnDrive(drive, "delete", target);
    expect(execution.filesystemProof).toEqual({
      kind: "workspace_deleted",
      afterState: "ignored",
      workspacePath: "docs/a.txt",
      sizeBytes: BYTES.byteLength,
      sha256: SHA,
      attestedBy: "drive",
    });
    await execution.compensate();
    expect(fake.fileBytes(PROJECT, "docs/a.txt")).toEqual(rebuilt);
  });

  test("a changed file outside the ignore rules still refuses", async () => {
    const { fake, open } = setup();
    await using drive = await open();
    await drive.apply([
      { kind: "write", path: "somic.runtime.json", bytes: new TextEncoder().encode('{"ignore":["build/"]}') },
      { kind: "write", path: "docs/a.txt", bytes: new TextEncoder().encode("HELLO") },
    ]);
    await expect(mutateProjectFileOnDrive(drive, "delete", target)).rejects.toThrow("changed after it was inspected");
    expect(fake.paths(PROJECT)).toContain("docs/a.txt");
  });

  test("restore streams the stored version in, never over an existing path", async () => {
    const { fake, open } = setup();
    await using drive = await open();
    const execution = await mutateProjectFileOnDrive(drive, "restore", target);
    expect(fake.fileBytes(PROJECT, "docs/a.txt")).toEqual(BYTES);
    expect(execution.filesystemProof.kind).toBe("workspace_restored");
    await expect(mutateProjectFileOnDrive(drive, "restore", target)).rejects.toThrow();
    await execution.compensate();
    expect(fake.paths(PROJECT)).toEqual(["docs"]);
  });
});
