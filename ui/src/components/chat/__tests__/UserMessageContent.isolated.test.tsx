import { afterAll, describe, expect, it, mock } from "bun:test";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

mock.module("../../shared/image-viewer-modal", () => ({ ImageViewerModal: () => null }));
afterAll(() => mock.restore());
const { UserMessageContent } = await import("../UserMessageContent");
describe("UserMessageContent", () => {
  it("renders duplicate agent mentions inline without deduping them into chips", () => {
    const html = renderToString(<UserMessageContent text="@codex @codex @claude review this" skills={[]} />);

    expect(html.match(/@codex/g)).toHaveLength(2);
    expect(html.match(/@claude/g)).toHaveLength(1);
    expect(html).toContain("text-info");
    expect(html).toContain("text-warning");
    expect(html).not.toContain("Remove");
  });

  it("renders project and teammate mention tokens as links, not raw markdown", () => {
    const projectId = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const userId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    const html = renderToString(
      <MemoryRouter>
        <UserMessageContent
          text={`check [@Dev Website](/projects/${projectId}) with [@claude](/u/${userId}) @codex`}
          skills={[]}
        />
      </MemoryRouter>,
    );

    expect(html).toContain(`href="/projects/${projectId}"`);
    expect(html).toContain('data-chat-mention="project"');
    expect(html).toContain("Dev Website");
    expect(html).toContain(`href="/u/${userId}"`);
    expect(html).toContain("@claude");
    // The person pill leads with their avatar (initial until the roster names a photo).
    expect(html).toMatch(/data-chat-mention="person"[^>]*>.*?data-slot="avatar"/);
    expect(html).not.toContain("](/");
    // A teammate named like an agent stays a person pill; the real tag still renders as a Fusion tag.
    expect(html.match(/text-warning/g) ?? []).toHaveLength(0);
    expect(html).toContain("text-info");
  });

  it("turns a bare https url into a new-tab link with the site favicon", () => {
    const html = renderToString(
      <UserMessageContent text="Open https://stripe.com/pricing and tell me the title." skills={[]} />,
    );

    expect(html).toContain('href="https://stripe.com/pricing"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('src="https://www.google.com/s2/favicons?domain_url=https%3A%2F%2Fstripe.com&amp;sz=64"');
    expect(html).toContain("and tell me the title.");
    expect(html).not.toContain('href="https://stripe.com/pricing."');
  });

  it("links an http url without a favicon and leaves plain text untouched", () => {
    const withHttp = renderToString(<UserMessageContent text="see http://intranet.local/x" skills={[]} />);
    const plain = renderToString(<UserMessageContent text="no links here" skills={[]} />);

    expect(withHttp).toContain('href="http://intranet.local/x"');
    expect(withHttp).not.toContain("favicon.ico");
    expect(plain).not.toContain("<a ");
  });

  it("renders a qualified mention with its friendly model label", () => {
    const html = renderToString(<UserMessageContent text="@codex/gpt-6.1-sol review this" skills={[]} />);

    expect(html).toContain("@codex · GPT-6.1 Sol");
    expect(html).toContain('title="@codex/gpt-6.1-sol"');
  });

  it("renders one chip per app the turn was sent with, and none when there are no apps", () => {
    const html = renderToString(
      <UserMessageContent
        text="Ship the release notes"
        skills={[]}
        apps={[
          { installationId: "inst-linear", slug: "linear", displayName: "Linear" },
          { installationId: "inst-stripe", slug: "stripe", displayName: "Stripe" },
        ]}
      />,
    );

    expect(html).toContain("Apps used in this message");
    expect(html).toContain('title="/linear"');
    expect(html).toContain('title="/stripe"');
    expect(html).not.toContain("Remove");

    const noApps = renderToString(<UserMessageContent text="Ship the release notes" skills={[]} />);
    expect(noApps).not.toContain("Apps used in this message");
  });

  it("renders a remix reference as a project chip instead of raw reference text", () => {
    const html = renderToString(
      <UserMessageContent
        text={"Make it blue\n\nRemix “Atlas” from this project.\n/showcase/123e4567-e89b-12d3-a456-426614174000"}
        skills={[]}
      />,
    );
    expect(html).toContain('aria-label="Project Atlas, remix"');
    expect(html).toContain("Make it blue");
    expect(html).not.toContain("/showcase/123e4567");
  });

  it("renders structured comment refs as visible chips", () => {
    const html = renderToString(
      <UserMessageContent
        text="Please fix this"
        skills={[]}
        comments={[
          {
            id: "comment-1",
            text: "Move the CTA up",
            x: 20,
            y: 30,
            page: "index.html",
            viewport: "desktop",
          },
        ]}
      />,
    );

    expect(html).toContain("Referenced comments");
    expect(html).toContain("Comment");
    expect(html).toContain("index.html");
    expect(html).toContain("desktop");
  });

  it("renders placed attachments at zero, middle, and end UTF-16 offsets", () => {
    const html = renderToString(
      <UserMessageContent
        text="start end"
        skills={[]}
        attachments={[
          { type: "file", fileId: "file-start", name: "start.txt", mimeType: "text/plain", insertAt: 0 },
          { type: "file", fileId: "file-middle", name: "middle.txt", mimeType: "text/plain", insertAt: 6 },
          { type: "file", fileId: "file-end", name: "end.txt", mimeType: "text/plain", insertAt: 9 },
        ]}
      />,
    );

    expect(html.indexOf("start.txt")).toBeLessThan(html.indexOf("start "));
    expect(html.indexOf("start ")).toBeLessThan(html.indexOf("middle.txt"));
    expect(html.indexOf("middle.txt")).toBeLessThan(html.indexOf(">end<"));
    expect(html.indexOf(">end<")).toBeLessThan(html.indexOf("end.txt"));
    expect(html.match(/Attached files/g)).toHaveLength(3);
  });

  it("plays a video attachment inline and draws other files as the shared file row", () => {
    const html = renderToString(
      <UserMessageContent
        text="see"
        skills={[]}
        attachments={[
          { type: "file", fileId: "file-v", name: "clip.mp4", mimeType: "video/mp4" },
          { type: "file", fileId: "file-d", name: "brief.pdf", mimeType: "application/pdf" },
        ]}
      />,
    );

    expect(html).toContain('<video src="/api/files/file-v/stream"');
    expect(html).toContain('aria-label="clip.mp4"');
    expect(html).toContain("brief.pdf");
    expect(html).toContain('href="/api/files/file-d/stream"');
    expect(html.indexOf("clip.mp4")).toBeLessThan(html.indexOf("brief.pdf"));
  });

  it("groups attachments that share an offset into one gallery without changing their order", () => {
    const html = renderToString(
      <UserMessageContent
        text="review"
        skills={[]}
        attachments={[
          { type: "image", fileId: "file-a", name: "first.png", mimeType: "image/png", insertAt: 3 },
          { type: "image", fileId: "file-b", name: "second.png", mimeType: "image/png", insertAt: 3 },
          { type: "image", fileId: "file-c", name: "third.png", mimeType: "image/png", insertAt: 3 },
        ]}
      />,
    );

    expect(html.match(/Attached files/g)).toHaveLength(1);
    expect(html).toContain("grid-cols-3");
    expect(html.match(/aspect-square/g)).toHaveLength(3);
    expect(html.indexOf("first.png")).toBeLessThan(html.indexOf("second.png"));
    expect(html.indexOf("second.png")).toBeLessThan(html.indexOf("third.png"));
  });

  it("uses UTF-16 offsets without placing an attachment inside a surrogate pair", () => {
    const html = renderToString(
      <UserMessageContent
        text="A😀B"
        skills={[]}
        attachments={[
          { type: "file", fileId: "file-before", name: "before.txt", mimeType: "text/plain", insertAt: 1 },
          { type: "file", fileId: "file-split", name: "split.txt", mimeType: "text/plain", insertAt: 2 },
          { type: "file", fileId: "file-after", name: "after.txt", mimeType: "text/plain", insertAt: 3 },
        ]}
      />,
    );

    expect(html.indexOf("before.txt")).toBeLessThan(html.indexOf("😀"));
    expect(html.indexOf("😀")).toBeLessThan(html.indexOf("after.txt"));
    expect(html.indexOf("Attached files")).toBeLessThan(html.indexOf("split.txt"));
  });

  it("downgrades malformed and legacy placement to the below-message fallback without dropping files", () => {
    const html = renderToString(
      <UserMessageContent
        text="keep every file"
        skills={[]}
        attachments={[
          { type: "file", fileId: "legacy", name: "legacy.txt", mimeType: "text/plain" },
          { type: "file", fileId: "negative", name: "negative.txt", mimeType: "text/plain", insertAt: -1 },
          { type: "file", fileId: "fraction", name: "fraction.txt", mimeType: "text/plain", insertAt: 1.5 },
          { type: "file", fileId: "infinite", name: "infinite.txt", mimeType: "text/plain", insertAt: Infinity },
          { type: "file", fileId: "past-end", name: "past-end.txt", mimeType: "text/plain", insertAt: 100 },
          {
            type: "file",
            fileId: "wrong-type",
            name: "wrong-type.txt",
            mimeType: "text/plain",
            insertAt: "2" as never,
          },
        ]}
      />,
    );
    const fallbackStart = html.indexOf("Attached files");

    expect(fallbackStart).toBeGreaterThan(-1);
    for (const name of [
      "legacy.txt",
      "negative.txt",
      "fraction.txt",
      "infinite.txt",
      "past-end.txt",
      "wrong-type.txt",
    ]) {
      expect(html.indexOf(name)).toBeGreaterThan(fallbackStart);
    }
  });
});
