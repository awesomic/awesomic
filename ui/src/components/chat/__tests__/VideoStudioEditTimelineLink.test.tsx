import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { setVideoStudioEnabledForTests } from "../../../lib/video-studio-availability";
import { VideoStudioHandoffCard } from "../VideoStudioHandoffCard";

// Open-source edition: the timeline editor is not installed, so the card keeps "Watch video" only.
describe("VideoStudioHandoffCard without the timeline editor", () => {
  // With Video Studio on, the only reason "Edit timeline" is absent is the missing editor.
  beforeEach(() => setVideoStudioEnabledForTests(true));
  afterEach(() => setVideoStudioEnabledForTests(null));

  test("a generated shot offers Watch video and no Edit timeline", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/tasks/task-1"]}>
        <Routes>
          <Route
            path="/tasks/:taskId"
            element={
              <VideoStudioHandoffCard
                handoff={{
                  kind: "generate",
                  projectId: "project",
                  shotId: "shot",
                  filePath: "video/renders/final.mp4",
                  fileId: "file",
                  jobId: "job",
                }}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    expect(html).toContain("Watch video");
    expect(html).not.toContain("Edit timeline");
  });
});
