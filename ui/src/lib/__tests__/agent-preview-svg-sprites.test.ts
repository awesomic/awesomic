import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DOMParser as LinkedomDOMParser } from "linkedom";
import { prepareAgentPreviewAssets } from "../agent-preview-assets";

const originalDOMParser = globalThis.DOMParser;
const privateRoot = "http://localhost:3200/api/agent/sessions/session-1/files/";
/** The project-files preview URL shape, where only `resolvePrivateAssetUrl` can answer. */
const projectPage = "http://localhost:3200/api/projects/project-1/files/file-page/content";
const projectAsset = "http://localhost:3200/api/projects/project-1/files/file-sprite/content";

const SPRITE =
  '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="logo" viewBox="0 0 24 24"><path d="M2 2h20v20H2z"/></symbol></svg>';

function page(body: string): string {
  return `<html><head><title>Landing</title></head><body><h1>Give your Mac a fresh start</h1>${body}</body></html>`;
}

function respond(body: string, status = 200): Response {
  return new Response(status === 200 ? body : null, { status, headers: { "content-type": "image/svg+xml" } });
}

beforeEach(() => {
  (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser =
    LinkedomDOMParser as unknown as typeof DOMParser;
});

afterEach(() => {
  (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser = originalDOMParser;
});

describe("inlineAgentPreviewSvgSprites", () => {
  it("inlines an external sprite symbol and points the reference at the local id", async () => {
    const result = await prepareAgentPreviewAssets(
      page('<svg class="icon"><use href="icons/sprite.svg#logo"/></svg>'),
      `${privateRoot}index.html`,
      { fetcher: async () => respond(SPRITE) },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain("Give your Mac a fresh start");
    expect(result.html).toContain('href="#logo"');
    expect(result.html).toContain('id="logo"');
    expect(result.html).toContain("M2 2h20v20H2z");
    expect(result.html).toContain("data-somic-preview-sprites");
    expect(result.html).not.toContain("sprite.svg");
    expect(result.html).not.toContain(privateRoot);
    expect(result.html).not.toContain('data-somic-preview-degraded="true"');
  });

  it("inlines a sprite reached through the project-file resolver, which is the live preview path", async () => {
    const result = await prepareAgentPreviewAssets(
      page('<svg><use href="assets/sprite.svg#logo"/></svg>'),
      projectPage,
      {
        resolvePrivateAssetUrl: (reference) => (reference.startsWith("assets/sprite.svg") ? projectAsset : null),
        fetcher: async () => respond(SPRITE),
      },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain('href="#logo"');
    expect(result.html).not.toContain(projectAsset);
  });

  it("fetches one sprite once however many icons reference it", async () => {
    let fetches = 0;
    const icons = ["logo", "logo", "logo"].map((id) => `<svg><use href="icons/sprite.svg#${id}"/></svg>`).join("");
    const result = await prepareAgentPreviewAssets(page(icons), `${privateRoot}index.html`, {
      fetcher: async () => {
        fetches += 1;
        return respond(SPRITE);
      },
    });

    expect(result.status).toBe("ready");
    expect(fetches).toBe(1);
  });

  it("strips script, event handlers, and nested external references out of the imported sprite", async () => {
    const hostile =
      '<svg><symbol id="logo"><script>alert(1)</script><path onclick="steal()" d="M0 0"/>' +
      '<use href="other.svg#deep"/></symbol></svg>';
    const result = await prepareAgentPreviewAssets(
      page('<svg><use href="icons/sprite.svg#logo"/></svg>'),
      `${privateRoot}index.html`,
      { fetcher: async () => respond(hostile) },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain('href="#logo"');
    expect(result.html).not.toContain("alert(1)");
    expect(result.html).not.toContain("onclick");
    expect(result.html).not.toContain("other.svg");
  });

  it("namespaces sprite ids that would shadow the page's own ids and rewrites the sprite's internal references", async () => {
    const sprite =
      '<svg><symbol id="logo"><path fill="url(#grad)" d="M0 0"/>' +
      '<linearGradient id="grad"><stop offset="0"/></linearGradient></symbol></svg>';
    const result = await prepareAgentPreviewAssets(
      page('<div id="logo">page owns this id</div><svg><use href="icons/sprite.svg#logo"/></svg>'),
      `${privateRoot}index.html`,
      { fetcher: async () => respond(sprite) },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain('href="#somic-sprite-1-logo"');
    expect(result.html).toContain('id="somic-sprite-1-logo"');
    expect(result.html).toContain('fill="url(#somic-sprite-1-grad)"');
    expect(result.html).toContain('id="somic-sprite-1-grad"');
    expect(result.html).toContain("page owns this id");
  });

  it("drops the icon and marks the document degraded when the sprite file is gone", async () => {
    const result = await prepareAgentPreviewAssets(
      page('<svg class="icon"><use href="icons/sprite.svg#logo"/></svg>'),
      `${privateRoot}index.html`,
      { fetcher: async () => respond("", 404) },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain("Give your Mac a fresh start");
    expect(result.html).toContain('data-somic-preview-degraded="true"');
    expect(result.html).toContain("icon_sprite_unavailable");
    expect(result.html).not.toContain("sprite.svg");
    expect(result.html).not.toContain("<use");
  });

  it("drops the icon when the sprite carries no matching symbol", async () => {
    const result = await prepareAgentPreviewAssets(
      page('<svg><use href="icons/sprite.svg#missing"/></svg>'),
      `${privateRoot}index.html`,
      { fetcher: async () => respond(SPRITE) },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain("Give your Mac a fresh start");
    expect(result.html).toContain("icon_sprite_unavailable");
    expect(result.html).not.toContain("<use");
  });

  it("drops the icon when the sprite URL answers with something that is not SVG", async () => {
    const result = await prepareAgentPreviewAssets(
      page('<svg><use href="icons/sprite.svg#logo"/></svg>'),
      `${privateRoot}index.html`,
      { fetcher: async () => respond("<html><body>signed out</body></html>") },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain("icon_sprite_unavailable");
    expect(result.html).not.toContain("signed out");
  });

  it("leaves a same-document reference alone and never fetches for it", async () => {
    let fetches = 0;
    const result = await prepareAgentPreviewAssets(
      page('<svg><symbol id="own"><path d="M1 1"/></symbol><use href="#own"/></svg>'),
      `${privateRoot}index.html`,
      {
        fetcher: async () => {
          fetches += 1;
          return respond(SPRITE);
        },
      },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain('href="#own"');
    expect(result.html).not.toContain("data-somic-preview-sprites");
    expect(fetches).toBe(0);
  });

  it("supports the xlink:href form older generators still emit", async () => {
    const result = await prepareAgentPreviewAssets(
      page('<svg><use xlink:href="icons/sprite.svg#logo"/></svg>'),
      `${privateRoot}index.html`,
      { fetcher: async () => respond(SPRITE) },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain('xlink:href="#logo"');
    expect(result.html).not.toContain("sprite.svg");
  });
});
