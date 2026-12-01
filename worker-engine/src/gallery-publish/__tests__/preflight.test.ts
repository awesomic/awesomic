import { describe, expect, test } from "bun:test";
import { type GalleryPreflightSource, runGalleryPreflight } from "../preflight.ts";

function fakeSource(files: Record<string, string>): GalleryPreflightSource {
  return {
    async readText(path) {
      return path in files ? (files[path] ?? null) : null;
    },
    async exists(path) {
      return path in files;
    },
    async readBytes(path) {
      return path in files ? new TextEncoder().encode(files[path]) : null;
    },
  };
}

describe("runGalleryPreflight — happy path", () => {
  test("walks HTML -> CSS -> assets and returns the exact closure", async () => {
    const source = fakeSource({
      "index.html": '<link rel="stylesheet" href="styles/app.css"><img src="images/hero.png">',
      "styles/app.css": '.hero { background: url("../images/bg.jpg"); }',
      "images/hero.png": "binary",
      "images/bg.jpg": "binary",
    });

    const result = await runGalleryPreflight(source, "index.html");

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.files).toEqual(["images/bg.jpg", "images/hero.png", "index.html", "styles/app.css"]);
    }
  });

  test("an entry with no dependencies is a clean single-file closure", async () => {
    const source = fakeSource({ "index.html": "<h1>hello</h1>" });
    const result = await runGalleryPreflight(source, "index.html");
    expect(result).toEqual({ ok: true, files: ["index.html"] });
  });

  test("includes local JavaScript needed by a static showcase", async () => {
    const source = fakeSource({
      "index.html": '<script src="scripts/app.js"></script>',
      "scripts/app.js": "document.body.dataset.ready = 'true';",
    });

    expect(await runGalleryPreflight(source, "index.html")).toEqual({
      ok: true,
      files: ["index.html", "scripts/app.js"],
    });
  });
});

describe("runGalleryPreflight — rejections", () => {
  test("rejects a missing entry document", async () => {
    const result = await runGalleryPreflight(fakeSource({}), "index.html");
    expect(result).toEqual({
      ok: false,
      rejections: [{ code: "GALLERY_PREFLIGHT_ENTRY_MISSING", referencedFrom: "index.html", ref: "index.html" }],
    });
  });

  test("rejects file:// with the scheme surfaced", async () => {
    const source = fakeSource({ "index.html": '<video src="file:///Users/me/hero.mp4"></video>' });
    const result = await runGalleryPreflight(source, "index.html");
    expect(result).toEqual({
      ok: false,
      rejections: [
        {
          code: "GALLERY_PREFLIGHT_REJECTED_SCHEME",
          referencedFrom: "index.html",
          ref: "file:///Users/me/hero.mp4",
          scheme: "file",
        },
      ],
    });
  });

  test("passes an absolute http(s) ref through uncopied, still rejecting the protocol-relative one", async () => {
    const source = fakeSource({
      "index.html": '<img src="https://cdn.example.com/x.png"><img src="//cdn.example.com/y.png">',
    });
    const result = await runGalleryPreflight(source, "index.html");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // Only the protocol-relative ref is an error. An absolute https ref is
      // left exactly as written, the way a static bundler treats it — it is not
      // the mutable source this feature freezes against.
      expect(result.rejections).toEqual([
        { code: "GALLERY_PREFLIGHT_PROTOCOL_RELATIVE", referencedFrom: "index.html", ref: "//cdn.example.com/y.png" },
      ]);
    }
  });

  test("a mailto: link is navigation, not an asset source — nothing to copy, so nothing to reject", async () => {
    const source = fakeSource({ "index.html": '<a href="mailto:hi@example.com">Contact</a>' });
    expect(await runGalleryPreflight(source, "index.html")).toEqual({ ok: true, files: ["index.html"] });
  });

  test("a tel: link is navigation, not an asset source", async () => {
    const source = fakeSource({ "index.html": '<a href="tel:+123456789">Call</a>' });
    expect(await runGalleryPreflight(source, "index.html")).toEqual({ ok: true, files: ["index.html"] });
  });

  test("a data: ref carries its content inline — there is nothing to copy and nothing to miss", async () => {
    const source = fakeSource({
      "index.html": '<img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E">',
    });
    expect(await runGalleryPreflight(source, "index.html")).toEqual({ ok: true, files: ["index.html"] });
  });

  test("an ordinary landing page with a contact link freezes clean — the everyday case, not an edge case", async () => {
    // Nearly every generated landing page carries mailto:/tel: contact links.
    // Rejecting them broke submission AND the migration pass for the common case.
    const source = fakeSource({
      "index.html": [
        '<link rel="stylesheet" href="./styles.css">',
        '<img src="./hero.png">',
        '<a href="mailto:hello@acme.com">Email us</a>',
        '<a href="tel:+1-555-0100">Call us</a>',
        '<a href="#pricing">Pricing</a>',
        '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">',
        '<a href="https://twitter.com/acme">Twitter</a>',
      ].join(""),
      "styles.css": "body { background: url('./bg.png'); }",
      "hero.png": "png",
      "bg.png": "png",
    });
    expect(await runGalleryPreflight(source, "index.html")).toEqual({
      ok: true,
      files: ["bg.png", "hero.png", "index.html", "styles.css"],
    });
  });

  test("file: still fails a page that is otherwise identical — the two behaviours never ride along", async () => {
    const source = fakeSource({
      "index.html": [
        '<a href="mailto:hello@acme.com">Email us</a>',
        '<a href="tel:+1-555-0100">Call us</a>',
        '<img src="file:///Users/designer/Desktop/hero.png">',
      ].join(""),
    });
    const result = await runGalleryPreflight(source, "index.html");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.rejections).toEqual([
        {
          code: "GALLERY_PREFLIGHT_REJECTED_SCHEME",
          referencedFrom: "index.html",
          ref: "file:///Users/designer/Desktop/hero.png",
          scheme: "file",
        },
      ]);
    }
  });

  test("a design that links Google Fonts freezes clean and copies only its own files", async () => {
    // Measured against the live SOLELAB showcase: rejecting external schemes
    // outright made typical real designs impossible to submit or migrate.
    const source = fakeSource({
      "index.html": [
        '<link rel="preconnect" href="https://fonts.googleapis.com">',
        '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Oswald&display=swap">',
        '<link rel="stylesheet" href="./styles.css">',
        '<img src="./hero.png">',
      ].join(""),
      "styles.css": "body { background: url('./bg.png'); }",
      "hero.png": "png",
      "bg.png": "png",
    });
    const result = await runGalleryPreflight(source, "index.html");
    expect(result).toEqual({ ok: true, files: ["bg.png", "hero.png", "index.html", "styles.css"] });
  });

  test("rejects root-absolute and traversal refs", async () => {
    const source = fakeSource({
      "index.html": '<img src="/etc/passwd"><img src="../../outside.png">',
    });
    const result = await runGalleryPreflight(source, "index.html");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.rejections.map((r) => r.code)).toEqual([
        "GALLERY_PREFLIGHT_ROOT_ABSOLUTE",
        "GALLERY_PREFLIGHT_TRAVERSAL",
      ]);
    }
  });

  test("a CDN-reserved /cdn-cgi/ script is not a project file, but other root-absolute scripts still fail", async () => {
    // Saved from a page the CDN had already rewritten (email obfuscation); the
    // host edge serves this path, so there is nothing to copy and nothing to miss.
    const cdn = fakeSource({
      "index.html":
        '<script data-cfasync="false" src="/cdn-cgi/scripts/5c5dd728/cloudflare-static/email-decode.min.js"></script><img src="a.png">',
      "a.png": "binary",
    });
    expect(await runGalleryPreflight(cdn, "index.html")).toEqual({ ok: true, files: ["a.png", "index.html"] });

    const lookalike = fakeSource({
      "index.html": '<script src="/not-cdn-cgi/x.js"></script><img src="/cdn-cgi-x/y.png">',
    });
    const result = await runGalleryPreflight(lookalike, "index.html");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.rejections.map((r) => r.ref)).toEqual(["/not-cdn-cgi/x.js", "/cdn-cgi-x/y.png"]);
  });

  test("rejects a missing local asset with a specific code, not a silent drop", async () => {
    const source = fakeSource({ "index.html": '<img src="images/ghost.png">' });
    const result = await runGalleryPreflight(source, "index.html");
    expect(result).toEqual({
      ok: false,
      rejections: [
        { code: "GALLERY_PREFLIGHT_MISSING_DEPENDENCY", referencedFrom: "index.html", ref: "images/ghost.png" },
      ],
    });
  });

  test("rejects manifest-invalid paths before materialization, whatever the file type", async () => {
    const source = fakeSource({
      "index.html": '<img src="images/hero*.png"><script src="scripts/app.exe"></script>',
      "images/hero*.png": "png",
      "scripts/app.exe": "binary",
    });

    const result = await runGalleryPreflight(source, "index.html");

    expect(result).toEqual({
      ok: false,
      rejections: [
        {
          code: "GALLERY_PREFLIGHT_NON_CANONICAL_PATH",
          referencedFrom: "index.html",
          ref: "images/hero*.png",
        },
        // Present, but not a type a copy carries, so the submission could never take it.
        { code: "GALLERY_PREFLIGHT_UNSHAREABLE_TYPE", referencedFrom: "index.html", ref: "scripts/app.exe" },
      ],
    });
  });

  test("admits the file names authors actually submit, spelled as they are", async () => {
    const source = fakeSource({
      "index.html": [
        '<img src="shelfish logo.svg">',
        '<img src="images/B4LL3R.JPG">',
        '<video><source src="videos/CL34T%20(1).webm"></video>',
        '<img src="%D0%BB%D0%BE%D0%B3%D0%BE.svg">',
      ].join(""),
      "shelfish logo.svg": "<svg/>",
      "images/B4LL3R.JPG": "jpeg",
      "videos/CL34T (1).webm": "webm",
      "лого.svg": "<svg/>",
    });

    const result = await runGalleryPreflight(source, "index.html");

    expect(result).toEqual({
      ok: true,
      files: ["images/B4LL3R.JPG", "index.html", "shelfish logo.svg", "videos/CL34T (1).webm", "лого.svg"].sort(),
    });
  });

  test("rejects two non-Latin names a case-insensitive filesystem stores as one file", async () => {
    const source = fakeSource({
      "index.html": '<img src="ς.svg"><img src="σ.svg">',
      "ς.svg": "a",
      "σ.svg": "b",
    });

    const result = await runGalleryPreflight(source, "index.html");

    expect(result).toEqual({
      ok: false,
      rejections: [{ code: "GALLERY_PREFLIGHT_CASE_COLLISION", referencedFrom: "index.html", ref: "σ.svg" }],
    });
  });

  test("refuses an ampersand in a file name, which HTML would read as a character reference", async () => {
    // A browser reads src="logo&copy;.svg" as logo©.svg; freezing the file
    // under its own name would publish a page whose image never loads.
    const source = fakeSource({
      "index.html": '<img src="logo&copy;.svg"><img src="R&amp;D.png">',
      "logo&copy;.svg": "<svg/>",
      "R&D.png": "png",
    });

    const result = await runGalleryPreflight(source, "index.html");

    expect(result).toEqual({
      ok: false,
      rejections: [
        { code: "GALLERY_PREFLIGHT_NON_CANONICAL_PATH", referencedFrom: "index.html", ref: "logo&copy;.svg" },
        { code: "GALLERY_PREFLIGHT_NON_CANONICAL_PATH", referencedFrom: "index.html", ref: "R&D.png" },
      ],
    });
  });

  test("rejects two files that differ only by capital letters", async () => {
    const source = fakeSource({
      "index.html": '<img src="Hero.png"><img src="hero.png">',
      "Hero.png": "a",
      "hero.png": "b",
    });

    const result = await runGalleryPreflight(source, "index.html");

    expect(result).toEqual({
      ok: false,
      rejections: [{ code: "GALLERY_PREFLIGHT_CASE_COLLISION", referencedFrom: "index.html", ref: "hero.png" }],
    });
  });

  test("accepts a 3D model the page preloads, which no file-type list named", async () => {
    const source = fakeSource({
      "dist/index.html": '<link rel="preload" href="assets/hero.glb" as="fetch" crossorigin>',
      "dist/assets/hero.glb": "glTF",
    });

    const result = await runGalleryPreflight(source, "dist/index.html");

    expect(result).toEqual({ ok: true, files: ["dist/assets/hero.glb", "dist/index.html"] });
  });

  test("carries a 3D model a page's inline script loads, and leaves its notes behind", async () => {
    const source = fakeSource({
      "statue-site/index.html": `<script type="module">
        new GLTFLoader().load("./assets/duck.glb", (gltf) => scene.add(gltf.scene));
      </script>`,
      "statue-site/assets/duck.glb": "glTF",
      "statue-site/notes.md": "internal notes",
    });

    const result = await runGalleryPreflight(source, "statue-site/index.html");

    expect(result).toEqual({ ok: true, files: ["statue-site/assets/duck.glb", "statue-site/index.html"] });
  });

  test("carries a model a script file loads, resolved against the page, not the script", async () => {
    const source = fakeSource({
      "site/index.html": '<script type="module" src="js/main.js"></script>',
      "site/js/main.js": 'loader.load("models/duck.glb"); fetch("data/config.json");',
      "site/models/duck.glb": "glTF",
      "site/js/models/duck.glb": "a decoy beside the script",
      "site/data/config.json": "{}",
    });

    const result = await runGalleryPreflight(source, "site/index.html");

    expect(result).toEqual({ ok: true, files: ["site/index.html", "site/js/main.js", "site/models/duck.glb"] });
  });

  test("follows the modules a script imports, each against the importing script, and the files they load", async () => {
    const source = fakeSource({
      "site/index.html": '<script type="module" src="js/main.js"></script>',
      "site/js/main.js": 'import { scene } from "./scene.js";',
      "site/js/scene.js": 'import "./main.js"; import { util } from "./lib/util.mjs"; loader.load("models/duck.glb");',
      "site/js/lib/util.mjs": "export const util = 1;",
      "site/models/duck.glb": "glTF",
    });

    const result = await runGalleryPreflight(source, "site/index.html");

    expect(result).toEqual({
      ok: true,
      files: ["site/index.html", "site/js/lib/util.mjs", "site/js/main.js", "site/js/scene.js", "site/models/duck.glb"],
    });
  });

  test("carries the WebAssembly decoder a script loads beside its model", async () => {
    const source = fakeSource({
      "site/index.html": '<script type="module" src="js/main.js"></script>',
      "site/js/main.js": 'dracoLoader.setDecoderPath("draco/"); fetch("draco/decoder.wasm");',
      "site/draco/decoder.wasm": "wasm",
    });

    const result = await runGalleryPreflight(source, "site/index.html");

    expect(result).toEqual({ ok: true, files: ["site/draco/decoder.wasm", "site/index.html", "site/js/main.js"] });
  });

  test("a script file naming a file that is not there, or outside the project, rejects nothing", async () => {
    const source = fakeSource({
      "index.html": '<script src="vendor/three.module.js"></script>',
      "vendor/three.module.js": 'const example = "textures/missing.png"; const up = "../../../escape.glb";',
    });

    expect(await runGalleryPreflight(source, "index.html")).toEqual({
      ok: true,
      files: ["index.html", "vendor/three.module.js"],
    });
  });

  test("a page showing copy-paste HTML in a text/plain block is not held to the files that HTML names", async () => {
    // Production 2026-11-03: a website kit embedded its export snippets as
    // <script type="text/plain">; their relative assets/*.png names blocked the
    // submission although the page itself loads its images from exports/.
    const source = fakeSource({
      "web/index.html": `<img src="exports/html/assets/hourglass.png">
        <script type="text/plain" id="snippet"><div class="el"><img src="assets/hourglass.png"></div>
        <img src="/assets/star-s.png"><img src="../../../outside.png"></script>`,
      "web/exports/html/assets/hourglass.png": "png",
    });

    expect(await runGalleryPreflight(source, "web/index.html")).toEqual({
      ok: true,
      files: ["web/exports/html/assets/hourglass.png", "web/index.html"],
    });
  });

  test("carries a file an inert block names when it is there, and still rejects one the page itself loads", async () => {
    const page = `<script type="application/ld+json">{"logo": "images/one.webp", "image": "images/gone.webp"}</script>
      <script>const hero = "images/hero.png";</script>`;
    expect(
      await runGalleryPreflight(fakeSource({ "index.html": page, "images/one.webp": "webp" }), "index.html"),
    ).toEqual({
      ok: false,
      rejections: [
        { code: "GALLERY_PREFLIGHT_MISSING_DEPENDENCY", referencedFrom: "index.html", ref: "images/hero.png" },
      ],
    });
    expect(
      await runGalleryPreflight(
        fakeSource({ "index.html": page, "images/one.webp": "webp", "images/hero.png": "png" }),
        "index.html",
      ),
    ).toEqual({ ok: true, files: ["images/hero.png", "images/one.webp", "index.html"] });
  });

  test("a file the page loads stays required even when an inert block names it too", async () => {
    const source = fakeSource({
      "index.html": '<img src="a/x.png"><script type="text/plain"><img src="a/x.png"></script>',
    });
    expect(await runGalleryPreflight(source, "index.html")).toEqual({
      ok: false,
      rejections: [{ code: "GALLERY_PREFLIGHT_MISSING_DEPENDENCY", referencedFrom: "index.html", ref: "a/x.png" }],
    });
  });

  test("a React page Babel runs in the browser is still held to the images it names", async () => {
    const source = fakeSource({
      "index.html": '<script type="text/babel">const App = () => <img src="images/hero.png" />;</script>',
    });
    expect(await runGalleryPreflight(source, "index.html")).toEqual({
      ok: false,
      rejections: [
        { code: "GALLERY_PREFLIGHT_MISSING_DEPENDENCY", referencedFrom: "index.html", ref: "images/hero.png" },
      ],
    });
  });

  test("rejects a missing CSS file referenced by the entry", async () => {
    const source = fakeSource({ "index.html": '<link rel="stylesheet" href="styles/ghost.css">' });
    const result = await runGalleryPreflight(source, "index.html");
    expect(result).toEqual({
      ok: false,
      rejections: [
        { code: "GALLERY_PREFLIGHT_MISSING_DEPENDENCY", referencedFrom: "index.html", ref: "styles/ghost.css" },
      ],
    });
  });

  test("collects every rejection in one pass, not just the first", async () => {
    const source = fakeSource({
      "index.html": `<img src="file:///etc/passwd">
        <img src="images/ghost.png">
        <img src="../outside.png">`,
    });
    const result = await runGalleryPreflight(source, "index.html");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.rejections.map((r) => r.code)).toEqual([
        "GALLERY_PREFLIGHT_REJECTED_SCHEME",
        "GALLERY_PREFLIGHT_TRAVERSAL",
        "GALLERY_PREFLIGHT_MISSING_DEPENDENCY",
      ]);
    }
  });

  test("a reference to a type no copy carries is named by its type, while a missing image stays missing", async () => {
    const source = fakeSource({
      "index.html": '<link rel="preload" href="notes.md" as="fetch"><img src="images/ghost.png">',
    });
    expect(await runGalleryPreflight(source, "index.html")).toEqual({
      ok: false,
      rejections: [
        { code: "GALLERY_PREFLIGHT_UNSHAREABLE_TYPE", referencedFrom: "index.html", ref: "notes.md" },
        { code: "GALLERY_PREFLIGHT_MISSING_DEPENDENCY", referencedFrom: "index.html", ref: "images/ghost.png" },
      ],
    });
  });

  test("a missing asset referenced only from CSS is still caught", async () => {
    const source = fakeSource({
      "index.html": '<link rel="stylesheet" href="app.css">',
      "app.css": '.hero { background: url("images/ghost.jpg"); }',
    });
    const result = await runGalleryPreflight(source, "index.html");
    expect(result).toEqual({
      ok: false,
      rejections: [
        { code: "GALLERY_PREFLIGHT_MISSING_DEPENDENCY", referencedFrom: "index.html", ref: "images/ghost.jpg" },
      ],
    });
  });
});

describe("runGalleryPreflight — non-rejectable exclusions stay silent", () => {
  test("anchors, fragments, and linked HTML pages are not rejections", async () => {
    const source = fakeSource({
      "index.html": '<a href="#section">x</a><a href="about.html">About</a><a href="pricing">Pricing</a>',
    });
    const result = await runGalleryPreflight(source, "index.html");
    expect(result).toEqual({ ok: true, files: ["index.html"] });
  });

  test("root-absolute extensionless anchor navigation is not a dependency", async () => {
    const source = fakeSource({
      "index.html": '<a href="/">Home</a><a href="/pricing">Pricing</a>',
    });
    expect(await runGalleryPreflight(source, "index.html")).toEqual({ ok: true, files: ["index.html"] });
  });
});
