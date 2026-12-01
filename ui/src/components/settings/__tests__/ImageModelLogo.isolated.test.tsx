import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { IMAGE_MODEL_OPTIONS } from "../../../lib/image-models";
import * as cnModule from "../../ui/cn";

// Runs in its own process in the per-file UI sweep so its process-global minimal
// icon surface cannot affect another UI test file.
const brandIcon = (brand: string) => () => <svg aria-hidden="true" data-brand-icon={brand} />;

mock.module("@/components/icons", () => ({
  ByteDanceIcon: brandIcon("bytedance-seed"),
  FluxIcon: brandIcon("black-forest-labs"),
  GoogleDeepMindIcon: brandIcon("google"),
  OpenAIBrandIcon: brandIcon("openai"),
}));
mock.module("@/components/ui/cn", () => cnModule);

const { ImageModelLogo } = await import("../ImageModelLogo");

describe("ImageModelLogo", () => {
  test("renders a brand icon for every image model in the selectable catalog", () => {
    for (const model of IMAGE_MODEL_OPTIONS) {
      const markup = renderToStaticMarkup(<ImageModelLogo model={model} />);

      expect(markup).toContain(`data-brand-icon="${model.brand}"`);
    }
  });
});
