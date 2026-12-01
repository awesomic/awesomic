import { describe, expect, test } from "bun:test";
import JSZip from "jszip";
import { deflateRaw } from "pako";
import {
  buildNodeTree,
  type FigNode,
  guidKey,
  hashToHex,
  inflateChunk,
  inflateEntryToUint8Capped,
  parseKiwiArchive,
} from "./fig-decode.ts";

describe("guidKey", () => {
  test("renders sessionID:localID", () => {
    expect(guidKey({ sessionID: 3, localID: 7 })).toBe("3:7");
  });
  test("empty string for missing guid", () => {
    expect(guidKey(undefined)).toBe("");
  });
});

describe("hashToHex", () => {
  test("renders an ordered byte map as hex", () => {
    expect(hashToHex({ "0": 0x2a, "1": 0xff, "2": 0x00 })).toBe("2aff00");
  });
  test("empty string for missing hash", () => {
    expect(hashToHex(undefined)).toBe("");
  });
});

describe("buildNodeTree", () => {
  test("groups children by parent and sorts by position string", () => {
    const nodes: FigNode[] = [
      { type: "DOCUMENT", name: "Document", guid: { sessionID: 0, localID: 0 } },
      {
        type: "CANVAS",
        name: "Page",
        guid: { sessionID: 0, localID: 1 },
        parentIndex: { guid: { sessionID: 0, localID: 0 }, position: "a" },
      },
      {
        type: "FRAME",
        name: "Second",
        guid: { sessionID: 0, localID: 3 },
        parentIndex: { guid: { sessionID: 0, localID: 1 }, position: "z" },
      },
      {
        type: "FRAME",
        name: "First",
        guid: { sessionID: 0, localID: 2 },
        parentIndex: { guid: { sessionID: 0, localID: 1 }, position: "b" },
      },
    ];
    const { root, childrenByParent } = buildNodeTree(nodes);
    expect(root?.name).toBe("Document");
    expect(childrenByParent.get("0:0")?.map((n) => n.name)).toEqual(["Page"]);
    expect(childrenByParent.get("0:1")?.map((n) => n.name)).toEqual(["First", "Second"]);
  });

  test("parentless nodes live under the empty-string key", () => {
    const nodes: FigNode[] = [{ type: "CANVAS", name: "Orphan", guid: { sessionID: 1, localID: 1 } }];
    const { root, childrenByParent } = buildNodeTree(nodes);
    expect(root).toBeNull();
    expect(childrenByParent.get("")?.map((n) => n.name)).toEqual(["Orphan"]);
  });
});

describe("parseKiwiArchive", () => {
  function buildArchive(chunks: Uint8Array[]): Uint8Array {
    const parts: number[] = [...Buffer.from("fig-kiwi", "latin1"), 0, 0, 0, 0]; // prelude + u32 version
    for (const chunk of chunks) {
      const size = chunk.byteLength;
      parts.push(size & 0xff, (size >> 8) & 0xff, (size >> 16) & 0xff, (size >> 24) & 0xff);
      parts.push(...chunk);
    }
    return new Uint8Array(parts);
  }

  test("splits length-prefixed chunks in order", () => {
    const a = new Uint8Array([1, 2, 3]);
    const b = new Uint8Array([9, 8]);
    const chunks = parseKiwiArchive(buildArchive([a, b]));
    expect(chunks).toHaveLength(2);
    expect([...chunks[0]!]).toEqual([1, 2, 3]);
    expect([...chunks[1]!]).toEqual([9, 8]);
  });

  test("throws when the prelude is not fig-kiwi", () => {
    expect(() => parseKiwiArchive(new Uint8Array(20))).toThrow(/not a fig-kiwi archive/);
  });

  test("stops at a truncated chunk rather than over-reading", () => {
    const valid = buildArchive([new Uint8Array([1, 2, 3])]);
    // Append a length prefix that overruns the buffer.
    const truncated = new Uint8Array([...valid, 0xff, 0xff, 0xff, 0x7f]);
    expect(parseKiwiArchive(truncated)).toHaveLength(1);
  });
});

describe("inflateChunk decompression guard", () => {
  test("returns the full payload when under the cap", () => {
    const payload = new Uint8Array(64 * 1024).fill(7);
    const out = inflateChunk(deflateRaw(payload), 1024 * 1024);
    expect(out.byteLength).toBe(payload.byteLength);
    expect(out[0]).toBe(7);
  });

  test("aborts a raw-DEFLATE bomb that inflates past the cap", () => {
    // 8 MB of zeros compresses to a few KB — the classic amplification.
    const bomb = deflateRaw(new Uint8Array(8 * 1024 * 1024));
    expect(bomb.byteLength).toBeLessThan(64 * 1024);
    expect(() => inflateChunk(bomb, 1024 * 1024)).toThrow(/cap/);
  });

  test("aborts a zstd bomb that inflates past the cap", () => {
    const bomb = Bun.zstdCompressSync(new Uint8Array(8 * 1024 * 1024));
    // sanity: high-ratio compressed payload routes through the zstd branch
    expect(bomb.byteLength).toBeLessThan(64 * 1024);
    expect(inflateChunk(bomb, 32 * 1024 * 1024).byteLength).toBe(8 * 1024 * 1024);
    expect(() => inflateChunk(bomb, 1024 * 1024)).toThrow(/cap/);
  });

  test("rejects a crafted zstd header whose window exceeds the cap up front", () => {
    // Frame magic + descriptor flg=0x00 (multi-segment, no content/dict fields)
    // + window descriptor 0xa0 → Window_Log 30 → a 1 GiB window declaration.
    const header = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0xa0]);
    expect(() => inflateChunk(header, 512 * 1024 * 1024)).toThrow(/window .* exceeds/);
  });
});

describe("inflateEntryToUint8Capped", () => {
  async function loadEntry(name: string, bytes: Uint8Array): Promise<JSZip.JSZipObject> {
    const zip = new JSZip();
    zip.file(name, bytes);
    const raw = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    const entry = (await JSZip.loadAsync(raw)).file(name);
    if (!entry) throw new Error("test zip entry missing");
    return entry;
  }

  test("returns the payload when the entry stays under the cap", async () => {
    const entry = await loadEntry("small", new Uint8Array(64 * 1024).fill(3));
    const out = await inflateEntryToUint8Capped(entry, 1024 * 1024);
    expect(out?.byteLength).toBe(64 * 1024);
  });

  test("returns null for an entry that inflates past the cap", async () => {
    // 8 MB stored in the zip, capped at 1 MB during inflation.
    const entry = await loadEntry("big", new Uint8Array(8 * 1024 * 1024));
    expect(await inflateEntryToUint8Capped(entry, 1024 * 1024)).toBeNull();
  });
});
