import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { setVideoStudioEnabledForTests } from "../../../lib/video-studio-availability";
import { Command, CommandList } from "../../ui";
import { VideoStudioPaletteItem } from "../VideoStudioPaletteItem";

const html = () =>
  renderToStaticMarkup(
    <Command>
      <CommandList>
        <VideoStudioPaletteItem onNavigate={() => {}} />
      </CommandList>
    </Command>,
  );

afterEach(() => setVideoStudioEnabledForTests(null));

describe("VideoStudioPaletteItem", () => {
  test("is not offered while Video Studio is off", () => {
    expect(html()).not.toContain("Video Studio");
    setVideoStudioEnabledForTests(false);
    expect(html()).not.toContain("Video Studio");
  });

  test("is offered while an admin has Video Studio on", () => {
    setVideoStudioEnabledForTests(true);
    expect(html()).toContain("Video Studio");
  });
});
