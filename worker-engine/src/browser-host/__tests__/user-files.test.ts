import { describe, expect, test } from "bun:test";
import { type BrowserUserIo, WRITE_AS_USER_SCRIPT, writeUserFile } from "../user-files.ts";

function recordingIo(code = 0) {
  const runs: Array<{ argv: string[]; stdin?: Uint8Array }> = [];
  const io: BrowserUserIo = {
    runAsUser: async (argv, stdin) => {
      runs.push({ argv, ...(stdin ? { stdin } : {}) });
      return code;
    },
    schedule: () => {},
  };
  return { io, runs };
}

describe("files in a browser user's tree", () => {
  test("are written by the user through the shell, never by root through the path", async () => {
    const { io, runs } = recordingIo();
    await writeUserFile(io, "/tmp/awesomic-browser/b-1234567/home/.Xauthority", new Uint8Array([1, 2, 3]));
    expect(runs).toEqual([
      {
        argv: ["/bin/sh", "-c", WRITE_AS_USER_SCRIPT, "sh", "/tmp/awesomic-browser/b-1234567/home/.Xauthority"],
        stdin: new Uint8Array([1, 2, 3]),
      },
    ]);
  });

  test("the write unlinks what is there and creates exclusively, private to the user", () => {
    expect(WRITE_AS_USER_SCRIPT).toBe('umask 077 && rm -f -- "$1" && set -C && cat > "$1"');
  });

  test("a failed write is an error", async () => {
    const { io } = recordingIo(1);
    await expect(writeUserFile(io, "/x", new Uint8Array())).rejects.toThrow("failed with 1");
  });
});
