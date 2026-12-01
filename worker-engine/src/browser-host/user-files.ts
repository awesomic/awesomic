/**
 * Files inside a browser user's tree are written *as that user*, never by
 * root through a path: the user owns every directory under its home and could
 * swap an entry for a symlink to anything on the VM between root's check and
 * root's write. As the user, a planted symlink can only reach what the user
 * could already write.
 */
import { type BrowserUser, runAsUserArgv } from "./users.ts";

export interface BrowserUserIo {
  /** Runs `argv` as the browser user with `stdin`; resolves to the exit code. */
  runAsUser(argv: string[], stdin?: Uint8Array): Promise<number>;
  schedule(fn: () => void, ms: number): void;
}

/** Runs commands as the browser user through `setpriv`, with an empty environment. */
export function browserUserIo(user: BrowserUser): BrowserUserIo {
  return {
    async runAsUser(argv, stdin) {
      const child = Bun.spawn([...runAsUserArgv(user), ...argv], {
        env: {},
        stdin: stdin ?? "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      return child.exited;
    },
    schedule(fn, ms) {
      setTimeout(fn, ms).unref?.();
    },
  };
}

/**
 * As the user: drop whatever sits at the path (a planted symlink is removed,
 * not followed), then create the file exclusively, 0600.
 */
export const WRITE_AS_USER_SCRIPT = 'umask 077 && rm -f -- "$1" && set -C && cat > "$1"';

/** Writes `bytes` to `path` (0600) as the browser user; the parent directory must exist. */
export async function writeUserFile(io: BrowserUserIo, path: string, bytes: Uint8Array): Promise<void> {
  const code = await io.runAsUser(["/bin/sh", "-c", WRITE_AS_USER_SCRIPT, "sh", path], bytes);
  if (code !== 0) throw new Error(`writing a browser user file failed with ${code}`);
}
