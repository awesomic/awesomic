import { describe, expect, test } from "bun:test";
import { chooserFileName, decodeChooserFiles } from "../file-chooser.ts";

describe("file chooser files", () => {
  test("a picked file keeps only its own printable name", () => {
    expect(chooserFileName("C:\\Users\\ada\\report.pdf")).toBe("report.pdf");
    expect(chooserFileName("../../etc/passwd")).toBe("passwd");
    expect(chooserFileName("a\u0000b\n.txt")).toBe("ab.txt");
    expect(chooserFileName("..")).toBe("file");
    expect(chooserFileName("")).toBe("file");
    expect(chooserFileName("x".repeat(500))).toHaveLength(200);
  });

  test("decodes base64 and refuses what is not", () => {
    expect(decodeChooserFiles([{ name: "a.txt", data_base64: "aGk=" }], false)).toEqual([
      { name: "a.txt", bytes: new Uint8Array([104, 105]) },
    ]);
    expect(() => decodeChooserFiles([{ name: "a", data_base64: "not base64!" }], false)).toThrow("not base64");
  });
});
