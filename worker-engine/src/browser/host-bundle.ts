/**
 * The browser host's code as one JavaScript file, bundled from
 * `browser-host/main.ts` by this worker at runtime and uploaded on every
 * ensure. The daemon on a VM therefore always runs this worker's version: the
 * bundle's content hash is the version written in the host receipt, and a
 * different hash on a VM means a redeploy, so the host is restarted.
 */
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

/** Entry point of the host daemon (owned by `browser-host/`). */
export const BROWSER_HOST_ENTRY_PATH = fileURLToPath(new URL("../browser-host/main.ts", import.meta.url));

export interface BrowserHostBundle {
  code: Uint8Array;
  /** First 16 hex chars of the bundle's SHA-256. */
  version: string;
  sha256: string;
}

type BrowserHostBundler = (entryPath: string) => Promise<Uint8Array>;

/** Bundles the host for the VM's Bun runtime: one ESM file, no external imports. */
const bunBrowserHostBundler: BrowserHostBundler = async (entryPath) => {
  const result = await Bun.build({ entrypoints: [entryPath], target: "bun", format: "esm", minify: true });
  const output = result.outputs[0];
  if (!result.success || result.outputs.length !== 1 || !output) {
    throw new Error(`browser host bundle failed: ${result.logs.map((entry) => entry.message).join("; ")}`);
  }
  return new Uint8Array(await output.arrayBuffer());
};

export function browserHostBundleOf(code: Uint8Array): BrowserHostBundle {
  const sha256 = createHash("sha256").update(code).digest("hex");
  return { code, sha256, version: sha256.slice(0, 16) };
}

let cached: Promise<BrowserHostBundle> | null = null;

/** The bundle, built once per worker process; a failed build is retried on the next call. */
export function buildBrowserHostBundle(
  bundler: BrowserHostBundler = bunBrowserHostBundler,
): Promise<BrowserHostBundle> {
  cached ??= bundler(BROWSER_HOST_ENTRY_PATH)
    .then(browserHostBundleOf)
    .catch((error: unknown) => {
      cached = null;
      throw error;
    });
  return cached;
}

/** Test seam: forget the process-wide bundle. */
export function resetBrowserHostBundleForTests(): void {
  cached = null;
}
