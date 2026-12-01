import { describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { applyTeamFavicon, syncTeamFavicon, type TeamFaviconDeps } from "../team-branding";

function headWithFavicon(): Document {
  const { document } = parseHTML(
    '<!doctype html><html><head><link rel="icon" type="image/png" href="/awesomic-favicon.png" /></head><body></body></html>',
  );
  return document as unknown as Document;
}

const icon = (doc: Document) => doc.querySelector<HTMLLinkElement>('link[rel~="icon"]');
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Each `render` call waits until the test settles it, so load order is explicit. */
function controllableDeps() {
  const pending = new Map<string, { resolve(blob: Blob): void; reject(err: Error): void }>();
  let next = 0;
  const deps = {
    render: mock(
      (url: string) =>
        new Promise<Blob>((resolve, reject) => {
          pending.set(url, { resolve, reject });
        }),
    ),
    createObjectURL: mock(() => `blob:favicon-${++next}`),
    revokeObjectURL: mock((_url: string) => undefined),
  } satisfies TeamFaviconDeps;
  return { deps, pending };
}

describe("applyTeamFavicon", () => {
  it("swaps the favicon and restores the default when cleared", () => {
    const doc = headWithFavicon();
    applyTeamFavicon(doc, "blob:a");
    expect(icon(doc)?.getAttribute("href")).toBe("blob:a");
    expect(icon(doc)?.getAttribute("type")).toBe("image/png");

    applyTeamFavicon(doc, null);
    expect(icon(doc)?.getAttribute("href")).toBe("/awesomic-favicon.png");
    expect(icon(doc)?.getAttribute("type")).toBe("image/png");
    expect(icon(doc)?.hasAttribute("data-default-href")).toBe(false);
  });

  it("switching teams never loses the original default", () => {
    const doc = headWithFavicon();
    applyTeamFavicon(doc, "blob:a");
    applyTeamFavicon(doc, "blob:b");
    expect(icon(doc)?.getAttribute("href")).toBe("blob:b");
    applyTeamFavicon(doc, null);
    expect(icon(doc)?.getAttribute("href")).toBe("/awesomic-favicon.png");
  });

  it("restoring when nothing was swapped is a no-op", () => {
    const doc = headWithFavicon();
    applyTeamFavicon(doc, null);
    expect(icon(doc)?.getAttribute("href")).toBe("/awesomic-favicon.png");
    expect(icon(doc)?.getAttribute("type")).toBe("image/png");
  });
});

describe("syncTeamFavicon", () => {
  it("shows the square render only once the logo has loaded, and restores on cleanup", async () => {
    const doc = headWithFavicon();
    const { deps, pending } = controllableDeps();
    const cleanup = syncTeamFavicon(doc, "/api/teams/a/logo?v=1", deps);
    expect(icon(doc)?.getAttribute("href")).toBe("/awesomic-favicon.png");

    pending.get("/api/teams/a/logo?v=1")?.resolve(new Blob(["png"], { type: "image/png" }));
    await flush();
    expect(icon(doc)?.getAttribute("href")).toBe("blob:favicon-1");

    cleanup();
    expect(icon(doc)?.getAttribute("href")).toBe("/awesomic-favicon.png");
    expect(deps.revokeObjectURL).toHaveBeenCalledWith("blob:favicon-1");
  });

  it("keeps the Awesomic icon when the logo fails to load (removed, offline)", async () => {
    const doc = headWithFavicon();
    const { deps, pending } = controllableDeps();
    syncTeamFavicon(doc, "/api/teams/a/logo?v=1", deps);
    pending.get("/api/teams/a/logo?v=1")?.reject(new Error("404"));
    await flush();
    expect(icon(doc)?.getAttribute("href")).toBe("/awesomic-favicon.png");
    expect(icon(doc)?.getAttribute("type")).toBe("image/png");
    expect(deps.createObjectURL).not.toHaveBeenCalled();
  });

  it("a slow load for a URL that was already replaced never wins", async () => {
    const doc = headWithFavicon();
    const { deps, pending } = controllableDeps();
    const cleanupOld = syncTeamFavicon(doc, "/api/teams/a/logo?v=1", deps);
    cleanupOld();
    syncTeamFavicon(doc, "/api/teams/a/logo?v=2", deps);

    pending.get("/api/teams/a/logo?v=2")?.resolve(new Blob(["new"]));
    await flush();
    pending.get("/api/teams/a/logo?v=1")?.resolve(new Blob(["old"]));
    await flush();
    expect(icon(doc)?.getAttribute("href")).toBe("blob:favicon-1");
    expect(deps.createObjectURL).toHaveBeenCalledTimes(1);
  });

  it("no logo means the default icon and nothing to load", () => {
    const doc = headWithFavicon();
    const { deps } = controllableDeps();
    const cleanup = syncTeamFavicon(doc, null, deps);
    expect(deps.render).not.toHaveBeenCalled();
    expect(icon(doc)?.getAttribute("href")).toBe("/awesomic-favicon.png");
    cleanup();
    expect(icon(doc)?.getAttribute("href")).toBe("/awesomic-favicon.png");
  });
});
