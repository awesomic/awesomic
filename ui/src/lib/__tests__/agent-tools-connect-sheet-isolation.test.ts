import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("Apps connect drawer ownership regression", () => {
  it("keeps ConnectDialog controlled by its open prop while the app list refetches", () => {
    const source = readFileSync(resolve(import.meta.dir, "../../components/connect/ConnectDialog.tsx"), "utf8");
    expect(source).toContain("<Dialog open={open} onOpenChange={handleOpenChange}>");
    expect(source).toContain("useEditableProjectPicker(open)");
  });
});
