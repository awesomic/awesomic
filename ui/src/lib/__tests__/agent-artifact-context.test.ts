import { describe, expect, test } from "bun:test";
import type { ArtifactPreview } from "../../api/artifact-discovery";
import { artifactContextFromRouteState } from "../agent-artifact-context";
import { readAgentV2RouteState } from "../agent-v2-route-state";

function route(search: string) {
  return readAgentV2RouteState(new URLSearchParams(search));
}

describe("artifactContextFromRouteState", () => {
  test("maps an exact open preview match to its nested bundle root", () => {
    const previews: ArtifactPreview[] = [
      {
        path: "sales-deck/slides/slide-01/index.html",
        bundleRoot: "sales-deck",
        kind: "slide",
      },
    ];

    expect(
      artifactContextFromRouteState(route("view=preview&file=sales-deck%2Fslides%2Fslide-01%2Findex.html"), previews),
    ).toEqual({
      bundleRoot: "sales-deck",
      activeFile: "sales-deck/slides/slide-01/index.html",
    });
  });

  test("defaults legacy previews without a bundleRoot field to the root bundle", () => {
    const previews = [{ path: "slides/slide-01/index.html", kind: "slide" as const }];

    expect(artifactContextFromRouteState(route("view=preview&file=slides%2Fslide-01%2Findex.html"), previews)).toEqual({
      bundleRoot: "",
      activeFile: "slides/slide-01/index.html",
    });
  });

  test("returns null outside preview mode or when the active file has no exact artifact match", () => {
    const previews: ArtifactPreview[] = [{ path: "index.html", bundleRoot: "", kind: "single" }];

    expect(artifactContextFromRouteState(route("view=chat"), previews)).toBeNull();
    expect(artifactContextFromRouteState(route("view=preview&file=missing.html"), previews)).toBeNull();
    expect(artifactContextFromRouteState(route("view=preview"), previews)).toBeNull();
  });
});
