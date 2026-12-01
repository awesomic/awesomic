import { expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { VideoGraphNode } from "../../../api/video-studio";
import { VideoStudioConnectionMenu } from "../VideoStudioConnectionMenu";

const selectedNode: VideoGraphNode = {
  id: "selected-node-uuid",
  nodeType: "video_generation",
  position: { x: 0, y: 0 },
  config: { title: "Hero reveal" },
  createdAt: "2026-07-21T00:00:00.000Z",
  updatedAt: "2026-07-21T00:00:00.000Z",
};

it("exposes a semantic keyboard trigger for the selected node without its raw id", () => {
  const html = renderToStaticMarkup(
    <VideoStudioConnectionMenu
      selectedNode={selectedNode}
      options={[
        {
          id: "source:out>selected-node-uuid:prompt",
          sourceNodeId: "source",
          sourceHandle: "out",
          targetNodeId: selectedNode.id,
          targetHandle: "prompt",
          label: "Direction (Text input), Text output → Hero reveal (Video generation), Motion prompt input",
        },
      ]}
      onConnect={() => {}}
    />,
  );

  expect(html).toContain('aria-label="Connect Hero reveal (Video generation)"');
  expect(html).toContain("Connect");
  expect(html).not.toContain(selectedNode.id);
});

it("does not add a floating command when no node is selected", () => {
  expect(
    renderToStaticMarkup(<VideoStudioConnectionMenu selectedNode={null} options={[]} onConnect={() => {}} />),
  ).toBe("");
});
