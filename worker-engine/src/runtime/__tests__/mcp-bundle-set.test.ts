import { describe, expect, test } from "bun:test";
import {
  buildRuntimeMcpBundleSet,
  RUNTIME_MCP_BUNDLE_FILES,
  RUNTIME_MCP_BUNDLE_MAX_BYTES,
  RUNTIME_MCP_BUNDLE_MEMBER_FILES,
  RUNTIME_MCP_BUNDLE_MEMBER_FILES_V1,
  RUNTIME_MCP_BUNDLE_SET_FORMAT_V1,
  RUNTIME_MCP_BUNDLE_SET_FORMAT_V2,
  RUNTIME_MCP_BUNDLE_SET_MANIFEST_NAME,
  RUNTIME_MCP_BUNDLE_SET_MAX_BYTES,
  RUNTIME_MCP_BUNDLE_SET_VERSION,
  readRuntimeMcpBundleReadiness,
} from "../mcp-bundle-set";
import { RUNTIME_MCP_BUNDLE_NAMES } from "../runtime-wire";

const companions = { "anchored-image-write.py": "print('write')\n" };
const sources = (overrides: Partial<Record<(typeof RUNTIME_MCP_BUNDLE_FILES)[number]["id"], string>> = {}) => ({
  app_runtime: "console.log('app');\n",
  studio_docs: "console.log('docs');\n",
  project_files: "console.log('files');\n",
  quality: "console.log('quality');\n",
  imagegen: "console.log('imagegen');\n",
  browser: "console.log('browser');\n",
  ...overrides,
});

function tarFiles(bytes: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  let offset = 0;
  while (offset + 512 <= bytes.byteLength) {
    const header = bytes.slice(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = Buffer.from(header.slice(0, 100)).toString("utf8").replace(/\0.*$/u, "");
    const sizeText = Buffer.from(header.slice(124, 136)).toString("ascii").replace(/\0.*$/u, "").trim();
    const size = Number.parseInt(sizeText || "0", 8);
    offset += 512;
    files.set(name, bytes.slice(offset, offset + size));
    offset += Math.ceil(size / 512) * 512;
  }
  return files;
}

describe("DigitalOcean MCP bundle set", () => {
  test("ships Browser as mcp-browser.js with Playwright resolved on the runner", () => {
    expect(RUNTIME_MCP_BUNDLE_FILES.find(({ id }) => id === "browser")).toEqual({
      id: "browser",
      file: "mcp-browser.js",
      external: ["playwright-core"],
      companions: [],
    });
  });

  test("creates deterministic v2 tar bytes with a checksum and size manifest", () => {
    const input = sources();
    const first = buildRuntimeMcpBundleSet(RUNTIME_MCP_BUNDLE_SET_FORMAT_V2, input, companions);
    const second = buildRuntimeMcpBundleSet(RUNTIME_MCP_BUNDLE_SET_FORMAT_V2, { ...input }, { ...companions });
    const files = tarFiles(first);

    expect(first).toEqual(second);
    expect(RUNTIME_MCP_BUNDLE_SET_VERSION).toBe(2);
    expect(RUNTIME_MCP_BUNDLE_SET_FORMAT_V2).toBe("mcp-bundle-set-v2");
    expect([...files.keys()]).toEqual([RUNTIME_MCP_BUNDLE_SET_MANIFEST_NAME, ...RUNTIME_MCP_BUNDLE_MEMBER_FILES]);
    const manifestBytes = files.get(RUNTIME_MCP_BUNDLE_SET_MANIFEST_NAME);
    if (!manifestBytes) throw new Error("expected bundle manifest");
    const manifest = Buffer.from(manifestBytes).toString("utf8");
    expect(manifest).toMatch(/^schema_version=2\n/u);
    expect(manifest).toMatch(/^sha256=[a-f0-9]{64} size_bytes=20 file=mcp-app-runtime\.js$/mu);
    expect(manifest).toMatch(/^sha256=[a-f0-9]{64} size_bytes=21 file=mcp-studio-docs\.js$/mu);
    expect(manifest).toMatch(/^sha256=[a-f0-9]{64} size_bytes=15 file=anchored-image-write\.py$/mu);
  });

  test("keeps v1 as the exact v21 two-bundle archive", () => {
    const files = tarFiles(buildRuntimeMcpBundleSet(RUNTIME_MCP_BUNDLE_SET_FORMAT_V1, sources(), companions));
    expect(RUNTIME_MCP_BUNDLE_SET_FORMAT_V1).toBe("mcp-bundle-set-v1");
    expect([...files.keys()]).toEqual([RUNTIME_MCP_BUNDLE_SET_MANIFEST_NAME, ...RUNTIME_MCP_BUNDLE_MEMBER_FILES_V1]);
    expect(Buffer.from(files.get(RUNTIME_MCP_BUNDLE_SET_MANIFEST_NAME) ?? []).toString("utf8")).toMatch(
      /^schema_version=1\n/u,
    );
  });

  test("rejects empty or oversized bundle sources before packaging, naming the bundle and bound", () => {
    expect(() =>
      buildRuntimeMcpBundleSet(RUNTIME_MCP_BUNDLE_SET_FORMAT_V2, sources({ app_runtime: "" }), companions),
    ).toThrow("RUNTIME_MCP_BUNDLE_SET_INVALID: mcp-app-runtime.js is empty");
    expect(() =>
      buildRuntimeMcpBundleSet(
        RUNTIME_MCP_BUNDLE_SET_FORMAT_V2,
        sources({ studio_docs: "x".repeat(RUNTIME_MCP_BUNDLE_MAX_BYTES + 1) }),
        companions,
      ),
    ).toThrow(
      `RUNTIME_MCP_BUNDLE_SET_INVALID: mcp-studio-docs.js is ${RUNTIME_MCP_BUNDLE_MAX_BYTES + 1} bytes; the per-bundle limit is ${RUNTIME_MCP_BUNDLE_MAX_BYTES}`,
    );
    expect(() =>
      buildRuntimeMcpBundleSet(
        RUNTIME_MCP_BUNDLE_SET_FORMAT_V2,
        sources({ studio_docs: "x".repeat(RUNTIME_MCP_BUNDLE_MAX_BYTES) }),
        companions,
      ),
    ).not.toThrow();
    expect(RUNTIME_MCP_BUNDLE_MAX_BYTES).toBe(2 * 1024 * 1024);
  });

  test("requires exactly the imagegen companion and raises only the set cap", () => {
    expect(() => buildRuntimeMcpBundleSet(RUNTIME_MCP_BUNDLE_SET_FORMAT_V2, sources(), {} as never)).toThrow(
      "expected companions anchored-image-write.py",
    );
    expect(RUNTIME_MCP_BUNDLE_SET_MAX_BYTES).toBe(8 * 1024 * 1024);
    expect(RUNTIME_MCP_BUNDLE_MAX_BYTES).toBe(2 * 1024 * 1024);
  });

  test("keeps the closed wire list, file definitions, and readiness shape in lockstep", () => {
    expect(RUNTIME_MCP_BUNDLE_FILES.map(({ id }) => id)).toEqual([...RUNTIME_MCP_BUNDLE_NAMES]);
  });

  test("reports imagegen ready only with its companion asset", () => {
    const present = new Set(["/opt/somic-mcp/mcp-imagegen.js", "/opt/somic-mcp/anchored-image-write.py"]);
    expect(readRuntimeMcpBundleReadiness((path) => present.has(path))).toMatchObject({
      imagegen: true,
      project_files: false,
      quality: false,
    });
  });

  test("reports browser ready only when its bundle and real headless-shell executable both exist", () => {
    const present = new Set(["/opt/somic-mcp/mcp-browser.js", "/test/chrome-headless-shell"]);
    expect(readRuntimeMcpBundleReadiness((path) => present.has(path), undefined, "/test/missing").browser).toBe(false);
    expect(
      readRuntimeMcpBundleReadiness(
        (path) => present.has(path),
        undefined,
        "/test/chrome-headless-shell",
        () => false,
      ).browser,
    ).toBe(false);
    expect(
      readRuntimeMcpBundleReadiness(
        (path) => present.has(path),
        undefined,
        "/test/chrome-headless-shell",
        () => true,
      ).browser,
    ).toBe(true);
  });
});
