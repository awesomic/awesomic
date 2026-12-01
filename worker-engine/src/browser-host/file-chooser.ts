/**
 * Files a person picks for a page's file chooser. The viewer sends them on the
 * stream (`file_chooser_answer`); the host writes each one into the browser
 * user's private uploads directory *as that user* (0600 under a 0700 tree), so
 * root never writes through a path the user controls, then hands the paths to
 * the intercepted chooser with `DOM.setFileInputFiles`. The files are removed
 * ten minutes later; the user's tree is wiped with the browser anyway.
 */
import { randomUUID } from "node:crypto";
import { BROWSER_FILE_CHOOSER_MAX_BYTES } from "@/shared/browser-contract.ts";
import { HostError } from "./errors.ts";
import type { BrowserUserIo } from "./user-files.ts";

/** Picked files are deleted this long after they were handed to the page. */
const FILE_CHOOSER_FILE_TTL_MS = 10 * 60_000;
const MAX_FILES = 32;
const MAX_NAME = 200;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

interface ChooserFile {
  name: string;
  bytes: Uint8Array;
}

/** A picked file's name as the page will see it: the last path segment, printable, bounded. */
export function chooserFileName(raw: string): string {
  const segment = raw.split(/[/\\]/).pop() ?? "";
  const base = [...segment]
    .filter((char) => char > "\u001f" && char !== "\u007f")
    .join("")
    .trim();
  const name = base.slice(0, MAX_NAME);
  return name && name !== "." && name !== ".." ? name : "file";
}

/**
 * The picked files, decoded and checked: at most one unless the chooser takes
 * several, and no more than `BROWSER_FILE_CHOOSER_MAX_BYTES` in total.
 */
export function decodeChooserFiles(
  files: ReadonlyArray<{ name: string; data_base64: string }>,
  multiple: boolean,
): ChooserFile[] {
  if (files.length > (multiple ? MAX_FILES : 1)) {
    throw new HostError("browser_op_not_allowed", multiple ? "Too many files." : "This field takes one file.");
  }
  const decoded = files.map((file) => {
    if (!BASE64_RE.test(file.data_base64)) throw new HostError("browser_op_not_allowed", "A file is not base64.");
    return { name: chooserFileName(file.name), bytes: new Uint8Array(Buffer.from(file.data_base64, "base64")) };
  });
  const total = decoded.reduce((sum, file) => sum + file.bytes.byteLength, 0);
  if (total > BROWSER_FILE_CHOOSER_MAX_BYTES) {
    throw new HostError("browser_op_not_allowed", "The files are larger than the upload limit.");
  }
  return decoded;
}

/** Writes the files under `root/<random>/<index>/<name>` as the user (0600) and returns their paths. */
export async function stageChooserFiles(root: string, files: ChooserFile[], io: BrowserUserIo): Promise<string[]> {
  const dir = `${root}/${randomUUID()}`;
  const paths: string[] = [];
  const removeLater = () =>
    io.schedule(() => {
      io.runAsUser(["/bin/rm", "-rf", "--", dir]).catch(() => {
        // The browser user's tree is wiped when the browser stops; nothing outlives that.
      });
    }, FILE_CHOOSER_FILE_TTL_MS);
  for (const [index, file] of files.entries()) {
    const path = `${dir}/${index}/${file.name}`;
    const code = await io.runAsUser(
      ["/bin/sh", "-c", 'umask 077 && set -C && mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', "sh", path],
      file.bytes,
    );
    if (code !== 0) {
      removeLater();
      throw new HostError("browser_action_failed", "The file could not be handed to the page.");
    }
    paths.push(path);
  }
  removeLater();
  return paths;
}
