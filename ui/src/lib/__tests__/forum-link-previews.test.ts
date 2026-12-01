import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  extractForumPreviewLinks,
  inferForumPostKind,
  splitForumTextLinks,
  titleFromSharedForumLink,
} from "../forum-link-previews";
import { instanceUiDefaults } from "../instance-ui-defaults";

// A Studio link is one on the instance's release host, or — on a self-host with none configured — on the
// app's own host; the page is served from that host here, so these cases hold in both editions.
const STUDIO = instanceUiDefaults.studioOrigin ?? "https://studio.example.test";
// defineProperty, not assignment: an earlier linkedom test in the same bun process can leave
// globalThis.location configurable but read-only.
const savedLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
beforeAll(() => {
  Object.defineProperty(globalThis, "location", { configurable: true, writable: true, value: new URL(STUDIO) });
});
afterAll(() => {
  if (savedLocation) Object.defineProperty(globalThis, "location", savedLocation);
  else Reflect.deleteProperty(globalThis, "location");
});

describe("extractForumPreviewLinks", () => {
  it("extracts unique links and trims sentence punctuation", () => {
    const links = extractForumPreviewLinks("See https://example.com/report?id=1. Also https://example.com/report?id=1");

    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      url: "https://example.com/report?id=1",
      host: "example.com",
      title: "Example Com",
      isStudio: false,
      previewUrl: null,
    });
  });

  it("recognizes Awesomic generation links", () => {
    const links = extractForumPreviewLinks(`Generated here: ${STUDIO}/tasks/abc123`);

    expect(links[0]).toMatchObject({
      title: "Awesomic generation",
      description: "Open the generated workspace, preview, files, and task context.",
      pathLabel: "tasks / abc123",
      isStudio: true,
      previewUrl: null,
    });
  });

  it("uses the shared Studio file name and preview URL for share links", () => {
    const url = `${STUDIO}/share/agent/e0e5a170-c13b-4492-af46-114e132368b8/preview?file=pages%2Fhero.html`;
    const links = extractForumPreviewLinks(`Shared file: ${url}`);

    expect(links[0]).toMatchObject({
      title: "hero.html",
      description: "Open the shared generated preview.",
      pathLabel: "pages / hero.html",
      isStudio: true,
      previewUrl: url,
    });
  });

  it("derives a post title from the shared Studio file name", () => {
    expect(
      titleFromSharedForumLink(
        `${STUDIO}/share/agent/e0e5a170-c13b-4492-af46-114e132368b8/preview?file=pages%2Fhero.html`,
      ),
    ).toBe("hero.html");
    expect(titleFromSharedForumLink(`${STUDIO}/tasks/abc123`)).toBeNull();
  });

  it("splits post body URLs into clickable link segments", () => {
    expect(splitForumTextLinks("Open https://example.com/report?id=1. Then read more.")).toEqual([
      { kind: "text", text: "Open " },
      { kind: "link", url: "https://example.com/report?id=1" },
      { kind: "text", text: ". Then read more." },
    ]);
  });
});

describe("inferForumPostKind", () => {
  it("tags Studio generation links as showcases", () => {
    expect(
      inferForumPostKind({
        title: "Generated landing page",
        body: `Here is the work ${STUDIO}/tasks/abc123`,
      }),
    ).toBe("showcase");
  });

  it("tags broken/error reports as issues before showcase hints", () => {
    expect(
      inferForumPostKind({
        title: "Preview is broken",
        body: "The Studio generation crashes when I open it.",
      }),
    ).toBe("issue");
  });

  it("tags question-shaped posts as questions", () => {
    expect(
      inferForumPostKind({
        title: "How do I export this?",
        body: "Can I export a generated page as a zip?",
      }),
    ).toBe("question");
  });

  it("defaults general asks to requests", () => {
    expect(
      inferForumPostKind({
        title: "Add better folder sorting",
        body: "Please make project folders easier to scan.",
      }),
    ).toBe("request");
  });
});

describe("Studio links on a different page host", () => {
  it("never treats an unrelated site as a Studio link", () => {
    expect(extractForumPreviewLinks("https://other.example.org/tasks/abc123")[0]).toMatchObject({
      isStudio: false,
      previewUrl: null,
    });
  });

});
