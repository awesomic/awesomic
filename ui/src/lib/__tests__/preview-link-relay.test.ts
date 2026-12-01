import { describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import {
  markPreviewDocumentLinks,
  PREVIEW_LINK_REF_ATTRIBUTE,
  PREVIEW_LINK_RELAY_SOURCE,
  PREVIEW_OPEN_LINK_MESSAGE_TYPE,
  PREVIEW_OPEN_URL_MESSAGE_TYPE,
  parsePreviewLinkMessage,
} from "../preview-link-relay";

function markedRefs(html: string): Array<string | null> {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  markPreviewDocumentLinks(document as unknown as Document);
  return Array.from(document.querySelectorAll("a, area")).map((anchor) =>
    anchor.getAttribute(PREVIEW_LINK_REF_ATTRIBUTE),
  );
}

describe("markPreviewDocumentLinks", () => {
  it("keeps the reference of each link to another project file", () => {
    expect(
      markedRefs(
        '<a href="about.html">About</a><a href=" ../pricing/index.html#plans ">Plans</a><a href="leads/">Leads</a><map><area href="team.html"></map>',
      ),
    ).toEqual(["about.html", "../pricing/index.html", "leads/", "team.html"]);
    expect(markedRefs('<a href="../other/page.html?access_token=secret#top">Other</a>')).toEqual([
      "../other/page.html",
    ]);
    expect(markedRefs('<a href="./">This folder</a>')).toEqual(["./"]);
  });

  it("leaves web, mail, in-page and root links unmarked", () => {
    expect(
      markedRefs(
        '<a href="https://example.com">Web</a><a href="mailto:a@b.co">Mail</a><a href="#top">Top</a><a href="/api/files/1">Root</a><a href="//cdn.example.com/x">Cdn</a><a>None</a>',
      ),
    ).toEqual([null, null, null, null, null, null]);
  });

  it("drops a marker the page wrote itself", () => {
    expect(
      markedRefs(
        `<a href="https://example.com" ${PREVIEW_LINK_REF_ATTRIBUTE}="../../secret.md">Web</a><a href="about.html" ${PREVIEW_LINK_REF_ATTRIBUTE}="../../secret.md">About</a>`,
      ),
    ).toEqual([null, "about.html"]);
  });
});

describe("parsePreviewLinkMessage", () => {
  it("reads a relayed project link and a relayed web address", () => {
    expect(parsePreviewLinkMessage({ type: PREVIEW_OPEN_LINK_MESSAGE_TYPE, ref: "about.html" })).toEqual({
      kind: "project",
      reference: "about.html",
    });
    expect(parsePreviewLinkMessage({ type: PREVIEW_OPEN_URL_MESSAGE_TYPE, url: "https://example.com/a?b=1" })).toEqual({
      kind: "web",
      url: "https://example.com/a?b=1",
    });
  });

  it("refuses any other scheme, shape or size", () => {
    for (const data of [
      null,
      "about.html",
      { type: "somic:preview-scrolled" },
      { type: PREVIEW_OPEN_LINK_MESSAGE_TYPE, ref: "" },
      { type: PREVIEW_OPEN_LINK_MESSAGE_TYPE, ref: 42 },
      { type: PREVIEW_OPEN_LINK_MESSAGE_TYPE, ref: "a".repeat(2049) },
      { type: PREVIEW_OPEN_URL_MESSAGE_TYPE, url: "javascript:alert(1)" },
      { type: PREVIEW_OPEN_URL_MESSAGE_TYPE, url: "data:text/html,hi" },
      { type: PREVIEW_OPEN_URL_MESSAGE_TYPE, url: "not a url" },
      { type: PREVIEW_OPEN_URL_MESSAGE_TYPE, url: "https://user:secret@example.com/" },
      { type: PREVIEW_OPEN_URL_MESSAGE_TYPE, url: `https://example.com/${"a".repeat(2048)}` },
    ]) {
      expect(parsePreviewLinkMessage(data)).toBeNull();
    }
  });
});

describe("PREVIEW_LINK_RELAY_SOURCE inside the frame", () => {
  function runFrame(body: string) {
    const { window } = parseHTML(`<!doctype html><html><body>${body}</body></html>`);
    const posted: unknown[] = [];
    const frameLocation = { hash: "" };
    // A fresh window object per frame: linkedom's window is shared, so the script's install-once flag
    // set on it would leave every later frame without a listener.
    const frameWindow = { parent: { postMessage: (data: unknown) => posted.push(data) } };
    new Function("window", "document", "location", PREVIEW_LINK_RELAY_SOURCE)(
      frameWindow,
      window.document,
      frameLocation,
    );
    const click = (selector: string, init: { button?: number; prevented?: boolean } = {}) => {
      const event = Object.assign(new window.Event("click", { bubbles: true, cancelable: true }), {
        button: init.button ?? 0,
      });
      const target = window.document.querySelector(selector);
      if (init.prevented) target?.addEventListener("click", (inner: Event) => inner.preventDefault());
      target?.dispatchEvent(event);
      return event.defaultPrevented;
    };
    return { posted, frameLocation, click, document: window.document };
  }

  it("relays a marked project link and a web link instead of navigating, and moves to a same-page section", () => {
    const { posted, frameLocation, click } = runFrame(
      `<a id="page" href="#" ${PREVIEW_LINK_REF_ATTRIBUTE}="about.html"><span>About</span></a><a id="web" href="https://example.com/">Web</a><a id="jump" href="#bottom">Jump</a><a id="empty" href="#">Emptied</a><p id="bottom">Bottom</p>`,
    );
    expect(click("#page span")).toBe(true);
    expect(click("#web")).toBe(true);
    expect(click("#jump")).toBe(true);
    expect(frameLocation.hash).toBe("bottom");
    expect(click("#empty")).toBe(true);
    expect(frameLocation.hash).toBe("bottom");
    expect(posted).toEqual([
      { type: PREVIEW_OPEN_LINK_MESSAGE_TYPE, ref: "about.html" },
      { type: PREVIEW_OPEN_URL_MESSAGE_TYPE, url: "https://example.com/" },
    ]);
  });

  it("reads a link when it is clicked, so one the page's script created or changed counts too", () => {
    const { posted, click, document } = runFrame(
      `<nav id="nav"></nav><a id="changed" href="#" ${PREVIEW_LINK_REF_ATTRIBUTE}="about.html">About</a><a id="root" href="/about">Root</a><a id="mail" href="mailto:a@b.co">Mail</a>`,
    );
    // A menu the page builds after load: never marked, never emptied by the URL pass.
    const built = document.createElement("a");
    built.setAttribute("id", "built");
    built.setAttribute("href", "team.html?tab=1#people");
    document.getElementById("nav")?.append(built);
    // A link the page re-pointed after load: its current address wins over its mark.
    document.getElementById("changed")?.setAttribute("href", "pricing.html");
    expect(click("#built")).toBe(true);
    expect(click("#changed")).toBe(true);
    // A root link would navigate the frame to the app; it does nothing instead.
    expect(click("#root")).toBe(true);
    // Any other scheme is left to the browser and the sandbox.
    expect(click("#mail")).toBe(false);
    expect(posted).toEqual([
      { type: PREVIEW_OPEN_LINK_MESSAGE_TYPE, ref: "team.html" },
      { type: PREVIEW_OPEN_LINK_MESSAGE_TYPE, ref: "pricing.html" },
    ]);
  });

  it("leaves a click the page already handled, and any button but the primary one, to the page", () => {
    const { posted, click } = runFrame(
      `<a id="handled" href="#" ${PREVIEW_LINK_REF_ATTRIBUTE}="about.html">About</a><a id="middle" href="https://example.com/">Web</a>`,
    );
    click("#handled", { prevented: true });
    expect(click("#middle", { button: 1 })).toBe(false);
    expect(posted).toEqual([]);
  });
});
