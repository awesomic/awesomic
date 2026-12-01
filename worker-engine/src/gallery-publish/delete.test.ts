import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteGalleryItemPublishContent } from "./delete.ts";

const roots: string[] = [];

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("deleteGalleryItemPublishContent", () => {
  test("removes only the UUID-scoped public proof root and stays idempotent", async () => {
    const root = await mkdtemp(join(tmpdir(), "gallery-account-delete-"));
    roots.push(root);
    const itemId = crypto.randomUUID();
    const survivorId = crypto.randomUUID();
    await mkdir(join(root, itemId, "bundles", "one", "content"), { recursive: true });
    await mkdir(join(root, survivorId), { recursive: true });
    await writeFile(join(root, itemId, "bundles", "one", "content", "index.html"), "personal");
    await writeFile(join(root, `${itemId}.jpg`), "thumbnail");
    await writeFile(join(root, survivorId, "index.html"), "shared");

    await deleteGalleryItemPublishContent(itemId, root);
    await deleteGalleryItemPublishContent(itemId, root);

    expect(await Bun.file(join(root, itemId, "bundles", "one", "content", "index.html")).exists()).toBe(false);
    expect(await Bun.file(join(root, `${itemId}.jpg`)).exists()).toBe(false);
    expect(await Bun.file(join(root, survivorId, "index.html")).text()).toBe("shared");
  });

  test("rejects a non-UUID path before filesystem mutation", async () => {
    const root = await mkdtemp(join(tmpdir(), "gallery-account-delete-"));
    roots.push(root);
    await expect(deleteGalleryItemPublishContent("../outside", root)).rejects.toThrow("INVALID_GALLERY_ITEM_ID");
  });
});
