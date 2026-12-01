import { describe, expect, test } from "bun:test";
import { sitePublishFolderIncompleteMessage } from "@/agent/capabilities/site-publish-folder-incomplete.ts";
import type { DriveFolderLeftBehind } from "@/project-files/drive-write-through.ts";

const none: DriveFolderLeftBehind = { unreadable: [], tooLarge: [], caseTwins: [], unsafeNames: [], changing: [] };
const left = (overrides: Partial<DriveFolderLeftBehind>): DriveFolderLeftBehind => ({ ...none, ...overrides });

describe("the folder publish names why each file stayed behind", () => {
  // The two broken chats of 28.10: an ordinary Vite and Next build the app user could not read.
  test("a build the project computer would not let Studio read names that reason, not a backslash, case or size", () => {
    const message = sitePublishFolderIncompleteMessage(
      "dist",
      left({ unreadable: ["dist/.well-known/", "dist/assets/WallEngine-DLzG9FEk.js", "dist/assets/de-B1.js"] }),
    );

    expect(message).toContain("nothing was published and the live site is unchanged");
    expect(message).toContain(
      "Studio was not allowed to read `dist/.well-known/`, `dist/assets/WallEngine-DLzG9FEk.js`, `dist/assets/de-B1.js`",
    );
    expect(message).toContain("If this chat wrote them there is nothing to fix");
    expect(message).toContain("rebuild dist in this chat");
    expect(message.match(/publish again/g)).toHaveLength(1);
    expect(message).not.toMatch(/backslash|letter case|size limit/);
  });

  test("each reason carries its own files and its own fix", () => {
    const message = sitePublishFolderIncompleteMessage(
      "out",
      left({
        tooLarge: ["out/video.mp4"],
        caseTwins: ["out/App.js", "out/Logo.svg"],
        unsafeNames: ["out/a\\b.png"],
        changing: ["out/index.html"],
      }),
    );

    expect(message).toContain("`out/video.mp4` is over the Files size limit (20 MB, 512 MB for videos)");
    expect(message).toContain(
      "`out/App.js`, `out/Logo.svg` differ from another file in the folder only by letter case",
    );
    expect(message).toContain("`out/a\\b.png` has a backslash in the name: rename it");
    expect(message).toContain("`out/index.html` kept changing while Studio copied it");
    expect(message).not.toContain("not allowed to read");
    expect(message.endsWith("Then publish again.")).toBe(true);
  });

  test("a long list names the first five per reason and counts the rest", () => {
    const images = Array.from({ length: 8 }, (_, i) => `out/images/card-${i}.webp`);

    const message = sitePublishFolderIncompleteMessage("out", left({ unreadable: images }));

    expect(message).toContain("`out/images/card-4.webp` and 3 more");
    expect(message).not.toContain("card-5.webp");
  });

  test("a copy that named no file says how a listing stops short, not a file fix", () => {
    const message = sitePublishFolderIncompleteMessage("out", none);

    expect(message).toContain("files in it appeared or vanished while Studio listed it");
    expect(message).toContain("more than 200,000 files or 5,000 folders");
    expect(message).not.toMatch(/backslash|letter case|size limit|not allowed to read/);
  });
});
