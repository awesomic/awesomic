import { describe, expect, test } from "bun:test";
import { nextFolderName } from "./next-folder-name";

describe("nextFolderName", () => {
  test("an empty folder gets Folder 1", () => {
    expect(nextFolderName([])).toBe("Folder 1");
  });

  test("skips a name a sibling still holds after an earlier folder was deleted", () => {
    // "Folder 1" was deleted; one sibling is left, and it is "Folder 2".
    expect(nextFolderName(["Folder 2"])).toBe("Folder 1");
    expect(nextFolderName(["Folder 1", "Folder 3"])).toBe("Folder 2");
    expect(nextFolderName(["Folder 1", "Folder 2"])).toBe("Folder 3");
  });

  test("matches names ignoring case, as the server does", () => {
    expect(nextFolderName(["folder 1", "FOLDER 2"])).toBe("Folder 3");
  });

  test("renamed siblings free their numbers", () => {
    expect(nextFolderName(["Brand", "Logos"])).toBe("Folder 1");
  });
});
