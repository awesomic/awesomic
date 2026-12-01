import { describe, expect, test } from "bun:test";
import {
  auditCssAssetRefs,
  auditLocalAssetRefs,
  auditScriptAssetRefs,
  extractLocalAssetRefs,
  extractLocalCssAssetRefs,
  findMissingLocalAssetRefs,
  versionLocalAssetRefs,
} from "../html-asset-refs.ts";

describe("extractLocalAssetRefs", () => {
  test("collects relative image, css and js refs in document order, de-duped", () => {
    const html = `<link rel="stylesheet" href="assets/app.css">
      <img src="images/hero.png"><img src="images/hero.png">
      <script src="js/app.js"></script>`;
    expect(extractLocalAssetRefs(html)).toEqual(["assets/app.css", "images/hero.png", "js/app.js"]);
  });

  test("ignores external, absolute, data and anchor refs", () => {
    const html = `<img src="https://cdn.example.com/x.png">
      <img src="/images/abs.png">
      <img src="data:image/png;base64,AAAA">
      <a href="#section">x</a>`;
    expect(extractLocalAssetRefs(html)).toEqual([]);
  });

  test("optionally keeps root-absolute authored asset requests for local render auditing", () => {
    const html = '<link rel="icon" href="/favicon.ico"><img src="/images/hero.png">';

    expect(
      extractLocalAssetRefs(html, {
        sourcePath: "slides/slide-01/index.html",
        includeRootAbsolute: true,
      }),
    ).toEqual(["/favicon.ico", "/images/hero.png"]);
  });

  test("rejects path traversal escaping the workspace", () => {
    expect(extractLocalAssetRefs('<img src="../secrets/key.png">')).toEqual([]);
    expect(extractLocalAssetRefs('<img src="images/../../etc/passwd">')).toEqual([]);
  });

  test("allows parent refs only when their page path keeps them inside the project", () => {
    expect(
      extractLocalAssetRefs('<link href="../../deck-tokens.css">', {
        sourcePath: "slides/slide-001/index.html",
      }),
    ).toEqual(["../../deck-tokens.css"]);
    expect(
      extractLocalAssetRefs('<link href="../../../secrets.css">', {
        sourcePath: "slides/slide-001/index.html",
      }),
    ).toEqual([]);
  });

  test("strips query string and hash, and resolves srcset / url()", () => {
    const html = `<img src="images/hero.png?v=2#x" srcset="images/a.png 1x, images/b.png 2x">
      <style>.bg{background:url('images/bg.jpg')}</style>`;
    expect(extractLocalAssetRefs(html).sort()).toEqual([
      "images/a.png",
      "images/b.png",
      "images/bg.jpg",
      "images/hero.png",
    ]);
  });

  test("keeps a percent-encoded #/? as part of the filename, not a stripped delimiter", () => {
    // `%23`/`%3F` is the only valid way to reference a file whose name literally
    // contains `#`/`?` (both legal project filenames). Decoding before stripping
    // the fragment/query truncated `hero#1.png` to `hero`, so the real asset was
    // reported missing and publish was blocked.
    expect(extractLocalAssetRefs('<img src="images/hero%231.png">')).toEqual(["images/hero#1.png"]);
    expect(extractLocalAssetRefs('<img src="images/chart%3Fv2.png">')).toEqual(["images/chart?v2.png"]);
    expect(extractLocalCssAssetRefs(`body{background:url('images/bg%231.png')}`)).toEqual(["images/bg#1.png"]);
    // An actual (unencoded) fragment/query is still stripped.
    expect(extractLocalAssetRefs('<img src="images/hero.png?v=2#x">')).toEqual(["images/hero.png"]);
    // findMissingLocalAssetRefs no longer flags the real file as missing.
    expect(
      findMissingLocalAssetRefs(
        [{ path: "index.html", html: '<img src="hero%231.png">' }],
        new Set(["index.html", "hero#1.png"]),
      ),
    ).toEqual([]);
  });

  test("keeps commas inside external srcset URLs instead of inventing local assets", () => {
    const external =
      "https://cdn3.macpaw.com/cdn-cgi/image/format=auto,quality=75,width=1638,dpr=2/images/content/hero.png";
    const html = `<img srcset="${external} 320w, ${external} 640w, images/local.png 2x">`;

    expect(extractLocalAssetRefs(html, { sourcePath: "cleanmymac/index.html" })).toEqual(["images/local.png"]);
  });

  test("never pulls in linked HTML pages as assets", () => {
    expect(extractLocalAssetRefs('<a href="about.html">about</a><link href="theme.css">')).toEqual(["theme.css"]);
  });

  test("collects lazy-load data-* attribute refs (media/font only)", () => {
    const html = `<img data-src="images/lazy.png">
      <div data-bg="images/bg.jpg"></div>
      <source data-srcset="images/a.webp 1x, images/b.webp 2x">
      <div data-tab="overview" data-src="not-an-asset"></div>`;
    expect(extractLocalAssetRefs(html).sort()).toEqual([
      "images/a.webp",
      "images/b.webp",
      "images/bg.jpg",
      "images/lazy.png",
    ]);
  });

  test("collects asset paths referenced from inside <script> string literals", () => {
    const html = `<script>
      const slides = ['images/arrow-hero.png', "images/arrow-night.png"];
      const hero = \`videos/hero.mp4\`;
      const api = "/api/route/without-extension";
      const label = "just some text";
    </script>`;
    expect(extractLocalAssetRefs(html).sort()).toEqual([
      "images/arrow-hero.png",
      "images/arrow-night.png",
      "videos/hero.mp4",
    ]);
  });

  test("does not treat non-script quoted asset-like strings as refs", () => {
    // Prose / JSON outside <script> must not be scanned as JS literals.
    expect(extractLocalAssetRefs('<p>see the file called "images/example.png" for details</p>')).toEqual([]);
  });

  test("de-dupes a ref that appears both as an attribute and in a script", () => {
    const html = `<img src="images/hero.png"><script>preload("images/hero.png")</script>`;
    expect(extractLocalAssetRefs(html)).toEqual(["images/hero.png"]);
  });

  test("a caller can widen which script literals count, without losing the default ones", () => {
    const html = `<script>load("models/duck.glb"); font("fonts/old.eot"); fetch("data/config.json");</script>`;
    const isModel = (path: string) => path.endsWith(".glb");

    expect(extractLocalAssetRefs(html)).toEqual(["fonts/old.eot"]);
    expect(extractLocalAssetRefs(html, { isExtraRuntimeAssetPath: isModel }).sort()).toEqual([
      "fonts/old.eot",
      "models/duck.glb",
    ]);
  });
});

describe("auditScriptAssetRefs", () => {
  test("scans a script file's literals with the same gate, skipping runtime-built paths", () => {
    const script = 'load("models/duck.glb"); load(`models/${name}.glb`); show("images/hero.png");';
    const refs = auditScriptAssetRefs(script, {
      sourcePath: "site/index.html",
      isExtraRuntimeAssetPath: (path) => path.endsWith(".glb"),
    });

    expect(refs.map((entry) => entry.ref)).toEqual(["models/duck.glb", "images/hero.png"]);
    expect(refs.every((entry) => entry.included)).toBe(true);
  });
});

describe("findMissingLocalAssetRefs", () => {
  test("flags refs that resolve to a file not present on disk", () => {
    const pages = [{ path: "index.html", html: '<img src="images/arrow-hero.png"><img src="images/real.png">' }];
    const existing = new Set(["index.html", "images/real.png"]);
    expect(findMissingLocalAssetRefs(pages, existing)).toEqual([
      { page: "index.html", ref: "images/arrow-hero.png", resolved: "images/arrow-hero.png" },
    ]);
  });

  test("resolves slide refs against the page directory (../../ → workspace root)", () => {
    const pages = [
      {
        path: "slides/slide-01/index.html",
        html: '<img src="../../images/hero.png"><img src="../../images/gone.png">',
      },
    ];
    const existing = new Set(["slides/slide-01/index.html", "images/hero.png"]);
    expect(findMissingLocalAssetRefs(pages, existing)).toEqual([
      { page: "slides/slide-01/index.html", ref: "../../images/gone.png", resolved: "images/gone.png" },
    ]);
  });

  test("catches a JS-injected asset ref that the plain img scan would miss", () => {
    const pages = [{ path: "index.html", html: "<script>const a = ['images/arrow-night.png'];</script>" }];
    expect(findMissingLocalAssetRefs(pages, new Set(["index.html"]))).toEqual([
      { page: "index.html", ref: "images/arrow-night.png", resolved: "images/arrow-night.png" },
    ]);
  });

  test("returns empty when every referenced asset exists", () => {
    const pages = [{ path: "index.html", html: '<img src="images/a.png"><video><source src="videos/b.mp4"></video>' }];
    const existing = new Set(["index.html", "images/a.png", "videos/b.mp4"]);
    expect(findMissingLocalAssetRefs(pages, existing)).toEqual([]);
  });

  test("audits ordinary references pages like every other generated output", () => {
    const pages = [
      { path: "references/generated-artifacts/old.html", html: '<link href="missing-old.css">' },
      { path: "deliverables/new.html", html: '<link href="missing-new.css">' },
    ];
    const existing = new Set(pages.map((page) => page.path));
    expect(findMissingLocalAssetRefs(pages, existing)).toEqual([
      {
        page: "references/generated-artifacts/old.html",
        ref: "missing-old.css",
        resolved: "references/generated-artifacts/missing-old.css",
      },
      {
        page: "deliverables/new.html",
        ref: "missing-new.css",
        resolved: "deliverables/missing-new.css",
      },
    ]);
  });

  test("does not flag runtime-built template-literal paths (images/photo-${i}.jpg)", () => {
    const pages = [{ path: "index.html", html: "<script>const src = `images/photo-${i}.jpg`;</script>" }];
    expect(findMissingLocalAssetRefs(pages, new Set(["index.html"]))).toEqual([]);
  });
});

describe("extractLocalCssAssetRefs", () => {
  test("extracts local url() assets and ignores external refs", () => {
    const css = `
      @font-face { src: url("./fonts/studio.woff2") format("woff2"); }
      .hero { background: url('../images/escape.png'), url("images/hero.webp?v=2#x"); }
      .bad { background: url("https://example.com/a.png"), url("/root.png"), url("data:image/png;base64,x"); }
    `;

    expect(extractLocalCssAssetRefs(css)).toEqual(["fonts/studio.woff2", "../images/escape.png", "images/hero.webp"]);
  });

  test("optionally keeps safe workspace-root refs for local request ownership audits", () => {
    const css = `
      .root { background: url("/favicon.ico"); }
      .relative { background: url("../favicon.ico?v=2"); }
      .escape { background: url("../../secrets.ico"); }
      .protocol { background: url("//cdn.example.com/favicon.ico"); }
      .external { background: url("https://example.com/favicon.ico"); }
    `;

    expect(
      extractLocalCssAssetRefs(css, {
        sourcePath: "styles/deck.css",
        includeRootAbsolute: true,
      }),
    ).toEqual(["/favicon.ico", "../favicon.ico"]);
  });

  test("keeps literal parentheses inside quoted asset filenames", () => {
    const css = `
      .video { background: url("../media/11630727-uhd%20(2).mp4?v=2#clip"); }
      .badge { background: URL('Images/color%3Dgreen(1).SVG'); }
      .literal { background: url("images/a%252Fb(3).png"); }
      .malformed { background: url("images/100%broken(4).png"); }
    `;

    expect(extractLocalCssAssetRefs(css, { sourcePath: "styles/site.css" })).toEqual([
      "../media/11630727-uhd (2).mp4",
      "Images/color=green(1).SVG",
      "images/a%2Fb(3).png",
      "images/100%broken(4).png",
    ]);

    expect(
      auditCssAssetRefs(`.video { background: url("../media/hero%20(2).mp4"); }`, {
        sourcePath: "styles/site.css",
      }),
    ).toEqual([
      {
        raw: "../media/hero%20(2).mp4",
        included: true,
        ref: "../media/hero (2).mp4",
      },
    ]);
  });

  test("decodes CSS escapes before classifying quoted and unquoted refs", () => {
    expect(
      extractLocalCssAssetRefs(String.raw`
        .plain { background: url(media/hero\).png); }
        .quoted { background: url("media/hero\(dark\).png"); }
        .hex { background: url("media/hero\20 shot.png"); }
      `),
    ).toEqual(["media/hero).png", "media/hero(dark).png", "media/hero shot.png"]);
    expect(
      extractLocalAssetRefs(String.raw`<style>.inline { background: url("media/hero\(dark\).png"); }</style>`),
    ).toEqual(["media/hero(dark).png"]);

    expect(
      auditCssAssetRefs(String.raw`.escape { background: url("\2e\2e\2f\2e\2e\2f secret.png"); }`, {
        sourcePath: "styles/site.css",
      }),
    ).toEqual([
      {
        raw: String.raw`\2e\2e\2f\2e\2e\2f secret.png`,
        included: false,
        reason: "traversal",
      },
    ]);
    expect(auditCssAssetRefs(String.raw`.external { background: url("\68 ttps://example.com/a.png"); }`)).toEqual([
      {
        raw: String.raw`\68 ttps://example.com/a.png`,
        included: false,
        reason: "external-scheme",
        scheme: "https",
      },
    ]);
    expect(
      auditLocalAssetRefs(String.raw`<style>.external { background: url("\68 ttps://example.com/a.png"); }</style>`),
    ).toEqual([
      {
        raw: String.raw`\68 ttps://example.com/a.png`,
        included: false,
        reason: "external-scheme",
        scheme: "https",
      },
    ]);
  });

  test("does not accept an unterminated quoted url() as an unquoted ref", () => {
    for (const malformed of [
      `.broken { background: url("images/unterminated.png); }`,
      `.broken { background: url( "images/unterminated.png); }`,
      `.broken { background: url( 'images/unterminated.png); }`,
    ]) {
      expect(extractLocalCssAssetRefs(malformed)).toEqual([]);
      expect(auditCssAssetRefs(malformed)).toEqual([]);
    }
  });

  test("joins valid CSS escaped line continuations before path lookup", () => {
    const lf = '.lf { background: url("media/hero\\\nshot.png"); }';
    const crlf = '.crlf { background: url("media/hero\\\r\nshot.png"); }';
    expect(extractLocalCssAssetRefs(lf)).toEqual(["media/heroshot.png"]);
    expect(extractLocalCssAssetRefs(crlf)).toEqual(["media/heroshot.png"]);
  });
});

describe("versionLocalAssetRefs", () => {
  test("adds a cache-busting version to local asset refs only", () => {
    const html = `<link rel="stylesheet" href="assets/app.css">
      <video poster="images/poster.jpg"><source src="videos/demo.mp4?old=1#clip" type="video/mp4"></video>
      <img srcset="images/a.png 1x, images/b.png?x=1 2x">
      <style>.bg{background:url('images/bg.jpg')}</style>
      <img src="/root.png"><img src="https://cdn.example.com/x.png"><a href="about.html">About</a>`;

    expect(versionLocalAssetRefs(html, "publish-1")).toContain(`href="assets/app.css?v=publish-1"`);
    expect(versionLocalAssetRefs(html, "publish-1")).toContain(`poster="images/poster.jpg?v=publish-1"`);
    expect(versionLocalAssetRefs(html, "publish-1")).toContain(`src="videos/demo.mp4?old=1&v=publish-1#clip"`);
    expect(versionLocalAssetRefs(html, "publish-1")).toContain(
      `srcset="images/a.png?v=publish-1 1x, images/b.png?x=1&v=publish-1 2x"`,
    );
    expect(versionLocalAssetRefs(html, "publish-1")).toContain(`url('images/bg.jpg?v=publish-1')`);
    expect(versionLocalAssetRefs(html, "publish-1")).toContain(`src="/root.png"`);
    expect(versionLocalAssetRefs(html, "publish-1")).toContain(`src="https://cdn.example.com/x.png"`);
    expect(versionLocalAssetRefs(html, "publish-1")).toContain(`href="about.html"`);
  });

  test("preserves comma-bearing external srcset URLs while versioning local candidates", () => {
    const external =
      "https://cdn3.macpaw.com/cdn-cgi/image/format=auto,quality=75,width=1638,dpr=2/images/content/hero.png";
    const html = `<img srcset="${external} 320w, images/local.png 2x">`;

    expect(versionLocalAssetRefs(html, "publish-1")).toBe(
      `<img srcset="${external} 320w, images/local.png?v=publish-1 2x">`,
    );
  });

  test("versions safe parent refs with source context but leaves project escapes unchanged", () => {
    const html = '<link href="../../deck-tokens.css"><link href="../../../secrets.css">';
    const versioned = versionLocalAssetRefs(html, "publish-1", {
      sourcePath: "slides/slide-001/index.html",
    });

    expect(versioned).toContain('href="../../deck-tokens.css?v=publish-1"');
    expect(versioned).toContain('href="../../../secrets.css"');
  });

  test("versions a quoted CSS url without truncating a parenthesized filename", () => {
    const versioned = versionLocalAssetRefs(
      `<style>.video{background:url("media/hero%20(2).mp4?old=1#clip")}</style>`,
      "publish-1",
    );

    expect(versioned).toContain(`url("media/hero%20(2).mp4?old=1&v=publish-1#clip")`);
  });

  test("preserves CSS escapes and quoted filename whitespace during versioning", () => {
    const versioned = versionLocalAssetRefs(
      String.raw`<style>
        .escaped{background:url(media/hero\).png)}
        .query{background:url(media/hero.png?label=hello\ world)}
        .hex-query{background:url(media/hero.png\3f old=1)}
        .spaces{background:url(" hero.png ")}
      </style>`,
      "publish-1",
    );

    expect(versioned).toContain(String.raw`url(media/hero\).png)`);
    expect(versioned).toContain(String.raw`url(media/hero.png?label=hello\ world)`);
    expect(versioned).toContain(String.raw`url(media/hero.png\3f old=1)`);
    expect(versioned).toContain(`url(" hero.png ?v=publish-1")`);
  });

  test("preserves escaped line continuations during versioning", () => {
    const lf = '<style>.lf{background:url("media/hero\\\nshot.png")}</style>';
    const crlf = '<style>.crlf{background:url("media/hero\\\r\nshot.png")}</style>';
    expect(versionLocalAssetRefs(lf, "publish-1")).toBe(lf);
    expect(versionLocalAssetRefs(crlf, "publish-1")).toBe(crlf);
  });

  test("does not rewrite an unterminated quoted url()", () => {
    for (const malformed of [
      `<style>.broken{background:url("images/unterminated.png)}</style>`,
      `<style>.broken{background:url( "images/unterminated.png)}</style>`,
      `<style>.broken{background:url( 'images/unterminated.png)}</style>`,
    ]) {
      expect(versionLocalAssetRefs(malformed, "publish-1")).toBe(malformed);
    }
  });
});

describe("percent-encoded refs (URL space → path space)", () => {
  test("decodes an encoded filename so it matches the file it names", () => {
    // Production: a page referenced "Amp%20up-sleep%20mode-05.jpg" while the
    // project file was "Amp up-sleep mode-05.jpg", so publishing was refused.
    expect(extractLocalAssetRefs(`<img src="Amp%20up-sleep%20mode-05.jpg">`)).toEqual(["Amp up-sleep mode-05.jpg"]);
    expect(
      findMissingLocalAssetRefs(
        [{ path: "index.html", html: `<img src="Amp%20up-sleep%20mode-05.jpg">` }],
        new Set(["Amp up-sleep mode-05.jpg"]),
      ),
    ).toEqual([]);
  });

  test("treats an encoded fragment as a fragment, not a required asset", () => {
    // Production: "index.html → missing %23n". %23 is "#".
    expect(extractLocalAssetRefs(`<a href="%23n">next</a>`)).toEqual([]);
    expect(extractLocalAssetRefs(`<a href="#n">next</a>`)).toEqual([]);
  });

  test("recognises an encoded scheme and an encoded parent escape", () => {
    expect(extractLocalAssetRefs(`<a href="mailto%3Ahi@example.com">mail</a>`)).toEqual([]);
    expect(extractLocalAssetRefs(`<img src="%2E%2E%2Fsecret.png">`, { sourcePath: "index.html" })).toEqual([]);
  });

  test("keeps a ref that is not valid percent-encoding verbatim", () => {
    // A literal % in a filename must not be dropped or mangled.
    expect(extractLocalAssetRefs(`<img src="100%.png">`)).toEqual(["100%.png"]);
    expect(extractLocalAssetRefs(`<img src="90%25-scale.png">`)).toEqual(["90%-scale.png"]);
  });

  test("decodes exactly once so a literal %20 in a filename survives", () => {
    expect(extractLocalAssetRefs(`<img src="a%2520b.png">`)).toEqual(["a%20b.png"]);
  });

  test("decodes css url() refs too", () => {
    expect(extractLocalCssAssetRefs(`body{background:url('hero%20shot.png')}`)).toEqual(["hero shot.png"]);
  });

  test("versioning rewrites the raw ref so published HTML keeps its encoding", () => {
    expect(versionLocalAssetRefs(`<img src="hero%20shot.png">`, "publish-1")).toContain(
      `src="hero%20shot.png?v=publish-1"`,
    );
    expect(versionLocalAssetRefs(`<a href="%23n">n</a>`, "publish-1")).toContain(`href="%23n"`);
  });
});

describe("extensionless refs are navigation, not assets", () => {
  test("an extensionless anchor target never becomes a required asset", () => {
    expect(extractLocalAssetRefs(`<a href="pricing">Pricing</a>`)).toEqual([]);
    expect(extractLocalAssetRefs(`<a href="docs/getting-started">Docs</a>`)).toEqual([]);
  });

  test("real extensioned assets are still collected", () => {
    expect(
      extractLocalAssetRefs(
        `<link rel="stylesheet" href="assets/app.css"><script src="bundle.js"></script><img src="hero.png">`,
      ),
    ).toEqual(["assets/app.css", "bundle.js", "hero.png"]);
  });
});

/**
 * Production 2026-07-31 refused a publish over
 * `missing &quot;https://cdn.prod.website-files.com/…&quot;`. The model wrote an
 * absolute URL with escaped quotes around it; left escaped, the `&quot;` prefix
 * hid the scheme so the absolute-URL test never fired and a remote asset was
 * demanded as a local file. This is the third distinct shape the same publish
 * failure took in prod, alongside the percent-encoded space and `%23n`.
 */
describe("extractLocalAssetRefs — HTML-escaped attribute values", () => {
  test("an entity-escaped absolute URL is not a required local asset", () => {
    expect(extractLocalAssetRefs('<img src="&quot;https://cdn.prod.website-files.com/x/y.png&quot;">')).toEqual([]);
  });

  test("an entity-escaped LOCAL file is still collected, under its real name", () => {
    // The escape must not become an excuse to drop genuine assets.
    expect(extractLocalAssetRefs('<img src="&quot;hero shot.png&quot;">')).toEqual(["hero shot.png"]);
  });

  test("a literal percent in a filename survives both decodes", () => {
    expect(extractLocalAssetRefs('<img src="100%.png">')).toEqual(["100%.png"]);
  });
});

/**
 * The navigation exclusion must be scoped to `<a href>` only. Applying it to
 * every attribute silently dropped legitimate extensionless project files from
 * missing-asset validation, publish materialization and `deploy_preview`
 * copying — project filenames may have no extension at all
 * (`validateProjectFileName` rejects only control characters and separators).
 */
describe("extractLocalAssetRefs — the extensionless gate is anchor-only", () => {
  test("an extensionless src is still a required asset", () => {
    expect(extractLocalAssetRefs('<img src="logo">')).toEqual(["logo"]);
    expect(extractLocalAssetRefs('<script src="runtime"></script>')).toEqual(["runtime"]);
    expect(extractLocalAssetRefs('<video poster="preview"></video>')).toEqual(["preview"]);
  });

  test("an extensionless link href is an asset, not navigation", () => {
    expect(extractLocalAssetRefs('<link rel="stylesheet" href="theme">')).toEqual(["theme"]);
  });

  test("an extensionless anchor href is still dropped as navigation", () => {
    expect(extractLocalAssetRefs('<a href="pricing">Pricing</a>')).toEqual([]);
  });

  test("an anchor href WITH an extension is still collected", () => {
    // Only extensionless navigation is excluded; a real asset behind an anchor
    // (a downloadable PDF) must still ship.
    expect(extractLocalAssetRefs('<a href="brochure.pdf">Download</a>')).toEqual(["brochure.pdf"]);
  });

  test("mixed markup keeps assets and drops only the nav target", () => {
    const html = '<a href="pricing">P</a><img src="logo"><img src="hero.png">';
    expect(extractLocalAssetRefs(html)).toEqual(["logo", "hero.png"]);
  });
});

/**
 * auditLocalAssetRefs/auditCssAssetRefs exist so a policy layer (Gallery
 * preflight) can reject specific ref classes instead of the silent drop
 * extractLocalAssetRefs uses for pure asset materialization. Every included
 * ref here must match extractLocalAssetRefs exactly — that equivalence is
 * the whole point of sharing one classifier instead of writing a second parser.
 */
describe("auditLocalAssetRefs — classifies every candidate instead of dropping it", () => {
  test("labels file://, external, protocol-relative, and data URLs with their scheme", () => {
    const html = `<img src="file:///etc/passwd">
      <img src="https://cdn.example.com/x.png">
      <img src="//cdn.example.com/y.png">
      <img src="data:image/png;base64,AAAA">`;
    const audit = auditLocalAssetRefs(html);
    expect(audit).toEqual([
      { raw: "file:///etc/passwd", included: false, reason: "external-scheme", scheme: "file" },
      { raw: "https://cdn.example.com/x.png", included: false, reason: "external-scheme", scheme: "https" },
      { raw: "//cdn.example.com/y.png", included: false, reason: "protocol-relative" },
      { raw: "data:image/png;base64,AAAA", included: false, reason: "external-scheme", scheme: "data" },
    ]);
  });

  test("labels root-absolute and traversal refs distinctly", () => {
    const audit = auditLocalAssetRefs('<img src="/images/abs.png"><img src="../secrets/key.png">');
    expect(audit).toEqual([
      { raw: "/images/abs.png", included: false, reason: "root-absolute" },
      { raw: "../secrets/key.png", included: false, reason: "traversal" },
    ]);
  });

  test("root-absolute is included, not audited-out, when includeRootAbsolute is set", () => {
    const audit = auditLocalAssetRefs('<img src="/images/hero.png">', { includeRootAbsolute: true });
    expect(audit).toEqual([{ raw: "/images/hero.png", included: true, ref: "/images/hero.png" }]);
  });

  test("root-absolute extensionless anchor navigation is not an asset rejection", () => {
    expect(auditLocalAssetRefs('<a href="/">Home</a><a href="/pricing">Pricing</a>')).toEqual([
      { raw: "/", included: false, reason: "anchor-navigation-no-extension" },
      { raw: "/pricing", included: false, reason: "anchor-navigation-no-extension" },
    ]);
    expect(auditLocalAssetRefs('<a href="/downloads/catalog.pdf">Catalog</a>')).toEqual([
      { raw: "/downloads/catalog.pdf", included: false, reason: "root-absolute" },
    ]);
  });

  test("does not treat HTML-looking template strings inside scripts as authored attributes", () => {
    const placeholder = "${" + "l.img}";
    const html = `<script>card.innerHTML = \`<img src="${placeholder}">\`;</script>`;
    expect(extractLocalAssetRefs(html)).toEqual([]);
    expect(auditLocalAssetRefs(html)).toEqual([]);
  });

  test("keeps script-body exclusion case-insensitive for valid uppercase closing tags", () => {
    const placeholder = "${" + "l.img}";
    const html = `<SCRIPT>card.innerHTML = \`<img src="${placeholder}">\`;</SCRIPT>`;
    expect(extractLocalAssetRefs(html)).toEqual([]);
    expect(auditLocalAssetRefs(html)).toEqual([]);
  });

  test("included refs match extractLocalAssetRefs's output exactly", () => {
    const html = `<link rel="stylesheet" href="assets/app.css">
      <img src="images/hero.png"><img src="images/hero.png">
      <script src="js/app.js"></script>
      <img src="https://cdn.example.com/external.png">`;
    const extracted = extractLocalAssetRefs(html);
    const auditedIncluded = auditLocalAssetRefs(html)
      .filter((entry) => entry.included)
      .map((entry) => entry.ref);
    // Audit doesn't dedupe (each occurrence is reported), extract does.
    expect(new Set(auditedIncluded)).toEqual(new Set(extracted));
  });

  test("marks a literal in an inert script block, and only there", () => {
    const html = `<script type="text/plain"><img src="assets/snippet.png"></script>
      <script type='application/ld+json'>{"logo": "brand/logo.svg"}</script>
      <script type=TEXT/PLAIN>"tpl/card.webp"</script>
      <script>const a = "js/classic.png";</script>
      <script type="module">const c = "js/module.png";</script>
      <script type="text/babel">const b = <img src="js/babel.png" />;</script>
      <script type="text/javascript; charset=utf-8">const d = "js/params.png";</script>
      <script data-type="text/plain">const e = "js/data-attr.png";</script>`;
    expect(auditLocalAssetRefs(html)).toEqual([
      { raw: "assets/snippet.png", included: true, ref: "assets/snippet.png", inInertScript: true },
      { raw: "brand/logo.svg", included: true, ref: "brand/logo.svg", inInertScript: true },
      { raw: "tpl/card.webp", included: true, ref: "tpl/card.webp", inInertScript: true },
      { raw: "js/classic.png", included: true, ref: "js/classic.png" },
      { raw: "js/module.png", included: true, ref: "js/module.png" },
      { raw: "js/babel.png", included: true, ref: "js/babel.png" },
      { raw: "js/params.png", included: true, ref: "js/params.png" },
      { raw: "js/data-attr.png", included: true, ref: "js/data-attr.png" },
    ]);
    // Materialization still sees every literal: a present file stays copyable.
    expect(extractLocalAssetRefs(html)).toContain("assets/snippet.png");
  });
});

describe("auditCssAssetRefs — classifies CSS url() candidates", () => {
  test("labels file:// and external CSS url() refs with their scheme", () => {
    const audit = auditCssAssetRefs(`.a { background: url("file:///etc/passwd"); }
      .b { background: url("https://cdn.example.com/x.png"); }
      .c { background: url("images/local.png"); }`);
    expect(audit).toEqual([
      { raw: "file:///etc/passwd", included: false, reason: "external-scheme", scheme: "file" },
      { raw: "https://cdn.example.com/x.png", included: false, reason: "external-scheme", scheme: "https" },
      { raw: "images/local.png", included: true, ref: "images/local.png" },
    ]);
  });
});
