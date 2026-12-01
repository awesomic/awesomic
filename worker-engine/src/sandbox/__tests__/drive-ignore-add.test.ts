import { describe, expect, test } from "bun:test";
import { addDriveIgnoreEntries } from "../drive-ignore-add.ts";
import { PROJECT_DRIVE_LEASE_REASONS, type ProjectDriveLease } from "../project-drive-access.ts";
import { createFakeProjectDriveAccess } from "./fake-project-drive-access.ts";

const PROJECT = "44444444-4444-4444-8444-444444444444";
const enc = (text: string) => new TextEncoder().encode(text);

async function drive() {
  const fake = createFakeProjectDriveAccess({ driveId: "drive_a" });
  const lease = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
  const read = async (path: string) =>
    new TextDecoder().decode((await lease.readFile(path, { maxBytes: 65536 })) ?? new Uint8Array());
  const paths = async () =>
    (await lease.scan({ ignore: [], maxEntries: 100, maxDirectories: 100, hashMaxBytes: -1 })).entries.map(
      (entry) => entry.path,
    );
  return { lease, read, paths };
}

describe("Studio adding ignore entries on the project Drive", () => {
  test("appends to the config's list, keeps every other field and says which file it edited", async () => {
    const { lease, read } = await drive();
    await lease.writeFile("somic.runtime.json", enc(JSON.stringify({ dev_command: "bun dev", ignore: ["tmp/"] })));

    expect(await addDriveIgnoreEntries(lease, ["node_modules/", "tmp/"])).toEqual({
      added: { file: "somic.runtime.json", entries: ["node_modules/"] },
      keptPath: null,
    });
    expect(JSON.parse(await read("somic.runtime.json"))).toEqual({
      dev_command: "bun dev",
      ignore: ["tmp/", "node_modules/"],
    });
  });

  test("creates a config holding only the entries it met when there is none", async () => {
    const { lease, read } = await drive();

    expect((await addDriveIgnoreEntries(lease, [".git/"])).added).toEqual({
      file: "somic.runtime.json",
      entries: [".git/"],
    });
    expect(JSON.parse(await read("somic.runtime.json"))).toEqual({ ignore: [".git/"] });
  });

  test("appends to the ignore file the config names and reports that file", async () => {
    const { lease, read } = await drive();
    const config = JSON.stringify({ ignore: ".studioignore" });
    await lease.writeFile("somic.runtime.json", enc(config));
    await lease.writeFile(".studioignore", enc("tmp/"));

    expect((await addDriveIgnoreEntries(lease, ["node_modules/"])).added).toEqual({
      file: ".studioignore",
      entries: ["node_modules/"],
    });
    expect(await read(".studioignore")).toBe("tmp/\nnode_modules/\n");
    expect(await read("somic.runtime.json")).toBe(config);
  });

  test("never adds a database sidecar: a SQLite WAL can hold committed data", async () => {
    const { lease, read } = await drive();

    expect((await addDriveIgnoreEntries(lease, ["*-wal", "*-shm"])).added).toBeNull();
    expect((await addDriveIgnoreEntries(lease, ["*-wal", ".git/"])).added).toEqual({
      file: "somic.runtime.json",
      entries: [".git/"],
    });
    expect(JSON.parse(await read("somic.runtime.json"))).toEqual({ ignore: [".git/"] });
  });

  test("leaves a config it cannot read untouched", async () => {
    const { lease, read } = await drive();
    await lease.writeFile("somic.runtime.json", enc("{ broken"));

    expect(await addDriveIgnoreEntries(lease, ["node_modules/"])).toEqual({ added: null, keptPath: null });
    expect(await read("somic.runtime.json")).toBe("{ broken");
  });

  test("never overwrites a config another chat changed after the read, and leaves no temp behind", async () => {
    const { lease, read, paths } = await drive();
    await lease.writeFile("somic.runtime.json", enc(JSON.stringify({ ignore: [] })));
    const theirs = JSON.stringify({ ignore: [], dev_command: "their edit" });
    const racing: ProjectDriveLease = {
      ...lease,
      replaceIfUnchanged: async (from, to, sha256) => {
        await lease.writeFile(to, enc(theirs));
        return lease.replaceIfUnchanged(from, to, sha256);
      },
    };

    expect(await addDriveIgnoreEntries(racing, ["node_modules/"])).toEqual({ added: null, keptPath: null });
    expect(await read("somic.runtime.json")).toBe(theirs);
    expect(await paths()).toEqual(["somic.runtime.json"]);
  });

  test("a temp that may hold another writer's edit is kept beside the config, where Files sees it", async () => {
    const { lease, paths } = await drive();
    await lease.writeFile("somic.runtime.json", enc(JSON.stringify({ ignore: [] })));
    const swapLost: ProjectDriveLease = { ...lease, replaceIfUnchanged: async () => "changed_temp_kept" };

    // The turn end refreshes the kept path into Files.
    expect(await addDriveIgnoreEntries(swapLost, ["node_modules/"])).toEqual({
      added: null,
      keptPath: "somic.runtime (1).json",
    });
    expect((await paths()).sort()).toEqual(["somic.runtime (1).json", "somic.runtime.json"]);
  });

  test("a kept write gets a name of its own when every numbered name is taken", async () => {
    const { lease, paths } = await drive();
    await lease.writeFile("somic.runtime.json", enc(JSON.stringify({ ignore: [] })));
    const crowded: ProjectDriveLease = {
      ...lease,
      replaceIfUnchanged: async () => "changed_temp_kept",
      // Every `somic.runtime (n).json` already exists.
      rename: async (from, to, options) => (/ \(\d+\)\.json$/.test(to) ? "exists" : lease.rename(from, to, options)),
    };

    const { keptPath } = await addDriveIgnoreEntries(crowded, ["node_modules/"]);
    expect(keptPath).toMatch(/^somic\.runtime \([0-9a-f]{8}\)\.json$/);
    expect(await paths()).toContain(keptPath ?? "");
    expect((await paths()).some((path) => path.startsWith(".somic-write-"))).toBe(false);
  });
});
