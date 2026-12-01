import { createHash } from "node:crypto";
import type { RuntimeBackendKind, RuntimeMcpBundleName } from "./runtime-wire.ts";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "./runtime-wire.ts";

export const RUNTIME_MCP_BUNDLE_SET_VERSION = 2 as const;
export const RUNTIME_MCP_BUNDLE_SET_FORMAT_V1 = "mcp-bundle-set-v1" as const;
export const RUNTIME_MCP_BUNDLE_SET_FORMAT_V2 = "mcp-bundle-set-v2" as const;
export type RuntimeMcpBundleSetFormat =
  | typeof RUNTIME_MCP_BUNDLE_SET_FORMAT_V1
  | typeof RUNTIME_MCP_BUNDLE_SET_FORMAT_V2;
export const RUNTIME_MCP_BUNDLE_SET_MANIFEST_NAME = "manifest.txt" as const;
export function runtimeMcpBundleSetFormat(value: string | null): RuntimeMcpBundleSetFormat | null {
  return value === RUNTIME_MCP_BUNDLE_SET_FORMAT_V1 || value === RUNTIME_MCP_BUNDLE_SET_FORMAT_V2 ? value : null;
}
/**
 * Bundle-set fetch authenticated by the runner's own live heartbeat token for the
 * named server (`server_id`). Verified, never consumed: it re-installs a set a
 * transient boot fetch failure left missing. It has its own path, not a flag on the
 * one-shot bundle route, so a control plane that predates it answers 404 and never
 * reads (and consumes) the live heartbeat token.
 */
export const RUNTIME_MCP_BUNDLE_SET_RECOVERY_PATH = "/internal/runtime/runner/mcp-bundle-set";
export const RUNTIME_MCP_BUNDLE_SET_SERVER_PARAM = "server_id" as const;
/**
 * Byte bounds on what a DigitalOcean runtime downloads and installs at boot.
 * Besides bounding the one-shot bootstrap fetch, they catch a bundle that
 * swallowed the worker's dependency graph: the app_runtime bundle once reached
 * 2.16 MB by importing the host's in-process lifecycle (database, Sentry, Vercel
 * SDK), and new runtimes booted without their tools (issue #4541). The
 * standalone bundles need under 1 MB, so the bounds were kept, not raised.
 */
export const RUNTIME_MCP_BUNDLE_MAX_BYTES = 2 * 1024 * 1024;
/**
 * The full set needs more than the old 5 MB cap. Quality and image generation
 * are required by Claude and Codex routes, so omitting them refused every runner
 * turn with `ROUTE_UNAVAILABLE mcp_tool_missing` before the provider could run.
 */
export const RUNTIME_MCP_BUNDLE_SET_MAX_BYTES = 8 * 1024 * 1024;

export const RUNTIME_MCP_BUNDLE_DIR = "/opt/somic-mcp" as const;
/** Runner Playwright registry; pinned against the Vercel snapshot path by tests. */
export const RUNTIME_MCP_PLAYWRIGHT_BROWSERS_DIR = "/opt/somic-pw" as const;
/** Stable symlink whose target is the installed executable, not merely its directory. */
export const RUNTIME_MCP_PLAYWRIGHT_HEADLESS_SHELL_PATH =
  `${RUNTIME_MCP_PLAYWRIGHT_BROWSERS_DIR}/chrome-headless-shell` as const;

export const RUNTIME_MCP_BUNDLE_FILES = [
  { id: "app_runtime", file: "mcp-app-runtime.js", external: [], companions: [] },
  { id: "studio_docs", file: "mcp-studio-docs.js", external: [], companions: [] },
  { id: "project_files", file: "mcp-project-files-client.js", external: [], companions: [] },
  { id: "quality", file: "mcp-quality.js", external: [], companions: [] },
  {
    id: "imagegen",
    file: "mcp-imagegen.js",
    external: [],
    companions: ["anchored-image-write.py"],
  },
  { id: "browser", file: "mcp-browser.js", external: ["playwright-core"], companions: [] },
] as const satisfies readonly {
  id: RuntimeMcpBundleName;
  file: string;
  external: readonly string[];
  companions: readonly string[];
}[];
const BUNDLE_FILES = RUNTIME_MCP_BUNDLE_FILES;
const LEGACY_BUNDLE_NAMES: ReadonlySet<RuntimeMcpBundleName> = new Set(["app_runtime", "studio_docs"]);

export type RuntimeMcpBundleId = (typeof BUNDLE_FILES)[number]["id"];
export type RuntimeMcpBundleCompanionFile = (typeof BUNDLE_FILES)[number]["companions"][number];
type RuntimeMcpBundleSources = Record<RuntimeMcpBundleId, string>;
type RuntimeMcpBundleCompanionSources = Record<RuntimeMcpBundleCompanionFile, string>;

export const RUNTIME_MCP_BUNDLE_MEMBER_FILES: readonly string[] = BUNDLE_FILES.flatMap(({ file, companions }) => [
  file,
  ...companions,
]);
export const RUNTIME_MCP_BUNDLE_MEMBER_FILES_V1: readonly string[] = BUNDLE_FILES.filter(({ id }) =>
  LEGACY_BUNDLE_NAMES.has(id),
).map(({ file }) => file);

const DROPLET_MCP_SERVERS: ReadonlySet<string> = new Set(BUNDLE_FILES.map(({ id }) => id));

export function readRuntimeMcpBundleReadiness(
  exists: (path: string) => boolean,
  bundleDir: string = RUNTIME_MCP_BUNDLE_DIR,
  browserExecutablePath: string = RUNTIME_MCP_PLAYWRIGHT_HEADLESS_SHELL_PATH,
  browserExecutableReady: (path: string) => boolean = exists,
): Record<RuntimeMcpBundleId, boolean> {
  return Object.fromEntries(
    BUNDLE_FILES.map(({ id, file, companions }) => {
      const bundleReady =
        exists(`${bundleDir}/${file}`) && companions.every((companion) => exists(`${bundleDir}/${companion}`));
      return [id, bundleReady && (id !== "browser" || browserExecutableReady(browserExecutablePath))];
    }),
  ) as Record<RuntimeMcpBundleId, boolean>;
}

/**
 * Whether a Droplet can run this first-party stdio MCP server. This set drives what
 * a Droplet turn is offered; cloud-init keeps its own accepted-member list
 * (`runner-bootstrap.ts`), bound to this one by a parity test in
 * `runner-bootstrap.test.ts`. Any other server would be offered to the agent and
 * then fail to start with "Module not found".
 */
export function dropletInstallsMcpBundle(server: string): boolean {
  return DROPLET_MCP_SERVERS.has(server);
}

/**
 * Whether a turn on this runtime can start the first-party Studio MCP server. Host and Vercel
 * carry every Studio bundle; a Droplet only the ones above. Absent means host/Vercel delivery.
 */
export function runtimeStartsStudioMcp(runtimeBackendKind: RuntimeBackendKind | undefined, server: string): boolean {
  switch (runtimeBackendKind) {
    case undefined:
    case "host":
    case "vercel":
      return true;
    case "digitalocean":
    case RUNTIME_PROVIDER_CLOUD_RUNNER:
      return dropletInstallsMcpBundle(server);
  }
}

/** Names what failed, so the operator log says which bundle broke which bound. */
function invalid(detail: string): never {
  throw new Error(`RUNTIME_MCP_BUNDLE_SET_INVALID: ${detail}`);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeAscii(target: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, "ascii");
  if (bytes.byteLength > length) invalid(`tar header field of ${length} bytes cannot hold ${bytes.byteLength} bytes`);
  target.set(bytes, offset);
}

function writeOctal(target: Uint8Array, offset: number, length: number, value: number): void {
  const octal = value.toString(8).padStart(length - 1, "0");
  if (octal.length !== length - 1) invalid(`tar header value ${value} does not fit ${length - 1} octal digits`);
  writeAscii(target, offset, length, `${octal}\0`);
}

function tarHeader(name: string, size: number): Uint8Array {
  const header = new Uint8Array(512);
  writeAscii(header, 0, 100, name);
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  writeAscii(header, 156, 1, "0");
  writeAscii(header, 257, 6, "ustar\0");
  writeAscii(header, 263, 2, "00");
  writeAscii(header, 265, 32, "root");
  writeAscii(header, 297, 32, "root");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  const checksumOctal = checksum.toString(8).padStart(6, "0");
  writeAscii(header, 148, 8, `${checksumOctal}\0 `);
  return header;
}

function tarFile(name: string, bytes: Uint8Array): Uint8Array {
  const paddedSize = Math.ceil(bytes.byteLength / 512) * 512;
  const output = new Uint8Array(512 + paddedSize);
  output.set(tarHeader(name, bytes.byteLength));
  output.set(bytes, 512);
  return output;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  if (total > RUNTIME_MCP_BUNDLE_SET_MAX_BYTES) {
    invalid(`bundle set is ${total} bytes; the limit is ${RUNTIME_MCP_BUNDLE_SET_MAX_BYTES}`);
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

export function buildRuntimeMcpBundleSet(
  format: RuntimeMcpBundleSetFormat,
  sources: RuntimeMcpBundleSources,
  companionSources: RuntimeMcpBundleCompanionSources,
): Uint8Array {
  if (
    Object.keys(sources).sort().join("\0") !==
    BUNDLE_FILES.map(({ id }) => id)
      .sort()
      .join("\0")
  ) {
    invalid(`expected bundles ${BUNDLE_FILES.map(({ id }) => id).join(", ")}; got ${Object.keys(sources).join(", ")}`);
  }
  const selectedBundles =
    format === RUNTIME_MCP_BUNDLE_SET_FORMAT_V1
      ? BUNDLE_FILES.filter(({ id }) => LEGACY_BUNDLE_NAMES.has(id))
      : BUNDLE_FILES;
  const companionFiles = BUNDLE_FILES.flatMap(({ companions }) => [...companions]);
  if (Object.keys(companionSources).sort().join("\0") !== [...companionFiles].sort().join("\0")) {
    invalid(`expected companions ${companionFiles.join(", ")}; got ${Object.keys(companionSources).join(", ")}`);
  }
  const member = (file: string, source: string) => {
    const bytes = Buffer.from(source, "utf8");
    if (bytes.byteLength === 0) invalid(`${file} is empty`);
    if (bytes.byteLength > RUNTIME_MCP_BUNDLE_MAX_BYTES) {
      invalid(`${file} is ${bytes.byteLength} bytes; the per-bundle limit is ${RUNTIME_MCP_BUNDLE_MAX_BYTES}`);
    }
    return { file, bytes };
  };
  const bundles = selectedBundles.flatMap(({ id, file, companions }) => [
    member(file, sources[id]),
    ...companions.map((companion) => member(companion, companionSources[companion])),
  ]);
  const manifest = Buffer.from(
    [
      `schema_version=${format === RUNTIME_MCP_BUNDLE_SET_FORMAT_V1 ? 1 : RUNTIME_MCP_BUNDLE_SET_VERSION}`,
      ...bundles.map(({ file, bytes }) => `sha256=${sha256(bytes)} size_bytes=${bytes.byteLength} file=${file}`),
      "",
    ].join("\n"),
    "utf8",
  );
  return concat([
    tarFile(RUNTIME_MCP_BUNDLE_SET_MANIFEST_NAME, manifest),
    ...bundles.map(({ file, bytes }) => tarFile(file, bytes)),
    new Uint8Array(1024),
  ]);
}
