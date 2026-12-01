/**
 * Cross-workspace parity: the client resolver's URL→path rule ==
 * `worker-engine/src/shared/html-asset-refs.ts`, the extractor that owns it.
 *
 * `resolveProjectFileForHtmlRef` is a MIRROR of the server rule, not a second
 * implementation. This test is what makes that claim checkable: one shared
 * corpus of refs goes through both sides, and for every ref they must agree on
 * (a) whether it names a local project asset at all and (b) which project-root
 * path it resolves to.
 *
 * The server side is exercised through `extractLocalAssetRefs`, which applies
 * `decodeRef` → `classifyRef` → `cleanRef` → traversal check; the client side
 * through the resolver, by handing it a file whose path is the expected
 * resolution and asserting it comes back.
 *
 * The two copies drifted before: the client used to keep only the ref's last
 * segment and decode that segment alone, so every nested ref silently failed to
 * resolve and one `<img src="images/logo.png">` blanked a whole preview
 * (issue #2001).
 */

import { describe, expect, it } from "bun:test";
// Direct cross-workspace import: `html-asset-refs.ts` imports nothing but
// `node:path`, so the extractor can be exercised from here as-is. Reading it as
// text and re-deriving the rule would just be a third copy of it.
import { extractLocalAssetRefs } from "../../../../worker-engine/src/shared/html-asset-refs.ts";
import type { ProjectFile } from "../../api/files";
import { resolveProjectFileForHtmlRef } from "../project-html-asset-ref";

function file(id: string, sourcePath: string): ProjectFile {
  return {
    id,
    projectId: "project-1",
    parentFolderId: null,
    kind: "generated_artifact",
    name: sourcePath.split("/").pop() ?? sourcePath,
    mimeType: "application/octet-stream",
    sizeBytes: 12,
    storagePath: `storage/${id}`,
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: { sourcePath },
    uploadStatus: "active",
    currentVersionId: "version-1",
    sourceRunId: null,
    uploadedBy: null,
    uploadedByName: null,
    uploadedByEmail: null,
    createdAt: "2026-04-25T00:00:00.000Z",
    updatedAt: "2026-04-25T00:00:00.000Z",
    deletedAt: null,
  };
}

/** The project-root path the server resolves `ref` to, or null when it excludes it. */
function serverResolution(ref: string, pagePath: string): string | null {
  const refs = extractLocalAssetRefs(`<img src="${ref}">`, { sourcePath: pagePath });
  const local = refs[0];
  if (local === undefined) return null;
  // `resolveProjectAssetName` in site-auto-publish.ts — join with the page dir.
  const pageDir = pagePath.includes("/") ? pagePath.slice(0, pagePath.lastIndexOf("/")) : ".";
  const joined = pageDir === "." ? local : `${pageDir}/${local}`;
  const segments: string[] = [];
  for (const segment of joined.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === ".." && segments.length > 0 && segments[segments.length - 1] !== "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/") || ".";
}

/** The project-root path the client resolves `ref` to, or null when it excludes it. */
function clientResolution(ref: string, pagePath: string, expectedPath: string): string | null {
  const page = file("page", pagePath);
  const asset = file("asset", expectedPath);
  return resolveProjectFileForHtmlRef(ref, page, [page, asset]) ? expectedPath : null;
}

const PAGES = ["index.html", "slides/slide-01.html", "a/b/c/page.html"];

const REFS = [
  // plain and nested locals
  "logo.png",
  "images/logo.png",
  "assets/icons/social/x.svg",
  "./images/logo.png",
  "images/logo.png?v=3",
  "images/logo.png#frag",
  "../images/hero.png",
  "../../images/hero.png",
  "fonts/Inter.woff2",
  "app.js",
  "styles.css",
  // decoding — once, over the whole ref
  "images/hero%20shot.png",
  "my%20images/hero.png",
  "images/100%.png",
  "images/hero%2520shot.png",
  "images%2Flogo.png",
  // a percent-encoded #/? is a literal filename char, not a delimiter
  "images/hero%231.png",
  "images/chart%3Fv2.png",
  // excluded classes
  "https://cdn.example.com/logo.png",
  "//cdn.example.com/logo.png",
  "/images/logo.png",
  "%2Fimages/logo.png",
  "data:image/png;base64,AAAA",
  "mailto:hi@example.com",
  "tel:+15551234",
  "#section",
  "",
  "pricing.html",
  "nested/page.htm",
  "&quot;https://cdn.example.com/logo.png&quot;",
  // traversal, both inside and past the project root
  "images/../logo.png",
  "images/../../logo.png",
  "../../../escape.png",
  "..%2F..%2F..%2Fescape.png",
];

describe("client ↔ server HTML asset ref parity", () => {
  for (const pagePath of PAGES) {
    for (const ref of REFS) {
      it(`agrees on ${JSON.stringify(ref)} from ${pagePath}`, () => {
        const expected = serverResolution(ref, pagePath);
        // A server resolution that lands back on the page itself is not an
        // asset for either side; the client excludes it by file identity.
        if (expected === pagePath) return;
        expect(clientResolution(ref, pagePath, expected ?? "unreachable")).toBe(expected);
      });
    }
  }
});
