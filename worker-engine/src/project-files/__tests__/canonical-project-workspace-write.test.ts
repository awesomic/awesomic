import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  assertCanonicalWorkspaceBaseline,
  parseVideoExportSourceReceipt,
  referencedVideoSourceVersions,
} from "../canonical-project-workspace-write.ts";

const id = "11111111-1111-4111-8111-111111111111";
const checksum = (text: string) => createHash("sha256").update(text).digest("hex");

describe("keep manual edits and rendered source provenance honest", () => {
  test("missing tree can be hydrated, but an untracked existing file cannot be overwritten", () => {
    expect(() => assertCanonicalWorkspaceBaseline(null, null)).not.toThrow();
    expect(() => assertCanonicalWorkspaceBaseline(null, checksum("saved"))).not.toThrow();
    expect(() => assertCanonicalWorkspaceBaseline(Buffer.from("untracked"), null)).toThrow("differs");
  });
  test("only the durable baseline permits replacement, preserving divergent bytes", () => {
    expect(() => assertCanonicalWorkspaceBaseline(Buffer.from("saved"), checksum("saved"))).not.toThrow();
    expect(() => assertCanonicalWorkspaceBaseline(Buffer.from("new chat edit"), checksum("saved"))).toThrow("differs");
  });
  test("embedded captions use the saved composition while external or unversioned media fail closed", () => {
    const doc = (item: unknown, asset: unknown) => ({
      composition: { tracks: [{ items: ["one"] }], items: { one: item }, assets: { media: asset } },
    });
    expect(
      referencedVideoSourceVersions(
        doc({ type: "captions", assetId: "media" }, { type: "caption", remoteUrl: null, captions: [] }),
      ).size,
    ).toBe(0);
    for (const remoteUrl of [
      "https://external.example/shot.mp4",
      `/api/files/${id}/stream`,
      `/api/files/${id}/stream?video_version=${id}&video_version=${id}`,
    ]) {
      expect(() =>
        referencedVideoSourceVersions(doc({ type: "video", assetId: "media" }, { type: "video", remoteUrl })),
      ).toThrow();
    }
    expect(() =>
      referencedVideoSourceVersions(
        doc({ type: "video", assetId: "media" }, { type: "caption", remoteUrl: null, captions: [] }),
      ),
    ).toThrow();
    expect(
      referencedVideoSourceVersions(
        doc(
          { type: "video", assetId: "media" },
          { type: "video", remoteUrl: `/api/files/${id}/stream?video_version=${id}` },
        ),
      ).get(id),
    ).toBe(id);
  });
  test("receipt validates nested UUIDs, expected absence, duplicates, and bounded size", () => {
    const receipt = {
      composition_version_id: id,
      assets: [{ file_id: id, version_id: id }],
      expected_version_id: null,
    };
    expect(parseVideoExportSourceReceipt(JSON.stringify(receipt))).toEqual(receipt);
    for (const bad of [
      null,
      "{}",
      JSON.stringify({ ...receipt, expected_version_id: undefined }),
      JSON.stringify({ ...receipt, assets: [{ file_id: id }] }),
      JSON.stringify({ ...receipt, assets: [receipt.assets[0], receipt.assets[0]] }),
      JSON.stringify({ ...receipt, composition_version_id: "not-a-version" }),
      " ".repeat(16_385),
    ]) {
      expect(() => parseVideoExportSourceReceipt(bad)).toThrow();
    }
  });
});
