import { describe, expect, test } from "bun:test";
import { createArtifactRequestHandlers } from "../server-artifact-handlers.ts";

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const logger = { error() {}, warn() {}, info() {}, debug() {} } as never;

// A site manifest lists a private run's pages, so it answers only the people
// who may open that run's other artifact files.
describe("artifact manifest access", () => {
  test("checks the run's artifact access before building the manifest", async () => {
    const checkedRoots: string[] = [];
    let queried = false;
    const handlers = createArtifactRequestHandlers({
      artifactAccess: {
        checkArtifactAccess: async (_req, rootId) => {
          checkedRoots.push(rootId);
          return new Response(null, { status: 403 });
        },
        authorizeArtifactStaticPath: async () => null,
        resolveGalleryPreviewFile: async () => new Response(null, { status: 404 }),
      },
      pool: {
        query: async () => {
          queried = true;
          return { rows: [] };
        },
      } as never,
      storage: {} as never,
    });
    const pathname = `/artifacts/${RUN_ID}/manifest.json`;

    const res = await handlers.handle(new Request(`http://test${pathname}`), "GET", pathname, logger);

    expect(res.status).toBe(403);
    expect(checkedRoots).toEqual([RUN_ID]);
    expect(queried).toBe(false);
  });
});
