/**
 * A single Bun process turns the sorted NUL path stream into aligned size and
 * SHA-256 streams. It holds only one path and one file stream at a time, so the
 * 200k-entry ceiling does not become an in-memory path map or an argv explosion.
 * Filesystem APIs receive Buffer paths to preserve arbitrary non-NUL path bytes.
 */
export const WORKSPACE_PULL_METADATA_SCRIPT = `
import { createHash } from "node:crypto";
import { closeSync, createReadStream, createWriteStream, fstatSync, openSync } from "node:fs";
import { once } from "node:events";

const [scanPath, sizesPath, hashesPath, writeHashes] = process.argv.slice(-4);
if (!scanPath || !sizesPath || !hashesPath || !writeHashes) process.exit(64);
const sizes = createWriteStream(sizesPath, { flags: "a" });
const hashes = createWriteStream(hashesPath, { flags: "a" });

async function write(output, chunk) {
  if (!output.write(chunk)) await once(output, "drain");
}

async function digestFile(fd) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream("", { fd, autoClose: false })) digest.update(chunk);
  return digest.digest("hex");
}

let pending = Buffer.alloc(0);
for await (const chunk of createReadStream(scanPath)) {
  pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
  let start = 0;
  for (let offset = 0; offset < pending.length; offset++) {
    if (pending[offset] !== 0) continue;
    if (offset === start) process.exit(65);
    const path = Buffer.from(pending.subarray(start, offset));
    const fd = openSync(path, "r");
    try {
      const info = fstatSync(fd, { bigint: true });
      if (!info.isFile()) process.exit(66);
      await write(sizes, Buffer.from(info.size.toString() + "\\0"));
      if (writeHashes === "1") await write(hashes, Buffer.from((await digestFile(fd)) + "\\0"));
    } finally {
      closeSync(fd);
    }
    start = offset + 1;
  }
  pending = pending.subarray(start);
}
if (pending.length !== 0) process.exit(67);
sizes.end();
hashes.end();
await Promise.all([once(sizes, "close"), once(hashes, "close")]);
`;

export const WORKSPACE_PULL_METADATA_SHELL_ARG = `'${WORKSPACE_PULL_METADATA_SCRIPT}'`;
