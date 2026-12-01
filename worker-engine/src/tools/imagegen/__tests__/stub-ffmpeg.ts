import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Bytes the stub writes for a JPEG copy, after the JPEG magic. */
const STUB_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.from("stub-jpeg")]);
export const STUB_JPEG_DATA_URI = `data:image/jpeg;base64,${STUB_JPEG.toString("base64")}`;
/** Bytes the stub writes for a PNG copy, after the PNG signature. */
const STUB_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from("stub-png")]);
export const STUB_PNG_DATA_URI = `data:image/png;base64,${STUB_PNG.toString("base64")}`;

/**
 * Puts an `ffmpeg` on PATH that swallows stdin and answers with a tiny JPEG,
 * or a PNG when asked for `-c:v png`, so the wiring around the real binary is
 * proven on machines (and CI runners) without ffmpeg. Returns the restore step.
 */
export function installStubFfmpeg(): () => void {
  const dir = mkdtempSync(join(tmpdir(), "stub-ffmpeg-"));
  const octal = (bytes: Buffer) => [...bytes].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("");
  const script = join(dir, "ffmpeg");
  writeFileSync(
    script,
    `#!/bin/sh\ncat > /dev/null\ncase "$*" in\n  *"-c:v png"*) printf '${octal(STUB_PNG)}' ;;\n  *) printf '${octal(STUB_JPEG)}' ;;\nesac\n`,
  );
  // CI runners use umask 0077, so the mode is set explicitly.
  chmodSync(script, 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${dir}:${previous ?? ""}`;
  return () => {
    process.env.PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  };
}
