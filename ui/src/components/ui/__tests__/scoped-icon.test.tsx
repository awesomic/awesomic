import { describe, expect, it } from "bun:test";
import { Star } from "lucide-react";
import { renderToString } from "react-dom/server";
import { StarIcon } from "../../maia/hugeicons";
import { ScopedIcon } from "../scoped-icon";
import { StyleScope } from "../style-scope";

describe("ScopedIcon", () => {
  it("draws the lucide icon on Mira, the default style", () => {
    const html = renderToString(<ScopedIcon lucide={Star} hugeicons={StarIcon} className="size-4" />);
    expect(html).toContain("lucide-star");
    expect(html).toContain("size-4");
  });

  it("draws the Hugeicons icon inside a Maia scope, hidden from assistive tech", () => {
    const html = renderToString(
      <StyleScope style="maia">
        <ScopedIcon lucide={Star} hugeicons={StarIcon} className="size-4" />
      </StyleScope>,
    );
    expect(html).not.toContain("lucide-star");
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("size-4");
  });
});
