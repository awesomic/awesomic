import { REDACTED_PROVIDER_VALUE } from "./failure-classifier.ts";

/**
 * A personal turn's provider transcripts outlive the turn in the chat's state
 * (so the next turn resumes them), but they record tool output verbatim: an
 * agent that printed its environment or `auth.json` would leave the person's
 * login there for every later turn in the chat. This script removes every
 * known form of it, before the turn's files sync and before release.
 *
 * Runs as the chat on a remote runtime (`node`) and as the worker on the host
 * (`bun`), so it is plain CommonJS for Linux. Argv: the transcript root, then a
 * private file holding the JSON array of forms (longest first). The caller
 * removes that file afterwards, never this script: the Vercel SDK re-sends a
 * launch whose answer it lost, and the second run must still find the forms. Every directory is held open and every name is
 * resolved through `/proc/self/fd/<fd>/`, so a directory swapped for a link
 * mid-walk cannot redirect a read, rewrite or delete outside the tree; links
 * are never followed. A file is rewritten through a sibling temp and rename,
 * compared as bytes (latin1 round-trips them exactly; every form is ASCII), and
 * deleted when it cannot be rewritten. Exit 1 only when a file that may hold a
 * form could be neither rewritten nor deleted.
 */
export const SCRUB_PROVIDER_TRANSCRIPTS_SCRIPT = `
const fs = require("node:fs");
const [root, formsPath] = process.argv.slice(1);
if (!root || !formsPath) process.exit(2);
const forms = JSON.parse(fs.readFileSync(formsPath, "utf8"));
if (!Array.isArray(forms) || forms.some((form) => typeof form !== "string" || form.length === 0)) process.exit(2);
const replacement = ${JSON.stringify(REDACTED_PROVIDER_VALUE)};
const DIRECTORY = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
let failed = false;
const pinned = (fd) => "/proc/self/fd/" + fd;
const discard = (path) => {
  try {
    fs.unlinkSync(path);
  } catch (error) {
    if (error && error.code !== "ENOENT") failed = true;
  }
};
const scrub = (base, name) => {
  const path = base + "/" + name;
  let text;
  let mode;
  try {
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return;
      mode = stat.mode & 0o777;
      text = fs.readFileSync(fd, "latin1");
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (error && error.code !== "ENOENT") discard(path);
    return;
  }
  let next = text;
  for (const form of forms) next = next.split(form).join(replacement);
  if (next === text) return;
  const temporary = base + "/." + name + ".somic-scrub-" + process.pid;
  try {
    fs.writeFileSync(temporary, next, { encoding: "latin1", flag: "wx", mode });
    fs.renameSync(temporary, path);
  } catch {
    discard(temporary);
    discard(path);
  }
};
const walk = (directoryFd) => {
  const base = pinned(directoryFd);
  let entries;
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    failed = true;
    return;
  }
  for (const entry of entries) {
    if (entry.isFile()) {
      scrub(base, entry.name);
    } else if (entry.isDirectory()) {
      let childFd;
      try {
        childFd = fs.openSync(base + "/" + entry.name, DIRECTORY);
      } catch (error) {
        if (!error || error.code !== "ENOENT") failed = true;
        continue;
      }
      try {
        walk(childFd);
      } finally {
        fs.closeSync(childFd);
      }
    }
  }
};
let rootFd = null;
try {
  rootFd = fs.openSync(root, DIRECTORY);
} catch (error) {
  if (!error || error.code !== "ENOENT") failed = true;
}
if (rootFd !== null) {
  try {
    walk(rootFd);
  } finally {
    fs.closeSync(rootFd);
  }
}
process.exit(failed ? 1 : 0);
`;
