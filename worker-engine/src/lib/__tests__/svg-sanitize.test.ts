import { describe, expect, it } from "bun:test";
import { looksLikeSvg, SVG_MIME, sanitizeSvg } from "../svg-sanitize.ts";

const BENIGN = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><linearGradient id="g"><stop offset="0" stop-color="#2e2e2e"/></linearGradient></defs><path d="M4 4h16v16H4z" fill="url(#g)"/><rect width="10" height="10"/></svg>`;

describe("looksLikeSvg", () => {
  it("accepts svg with xml decl, comments, doctype and leading whitespace", () => {
    expect(looksLikeSvg(BENIGN)).toBe(true);
    expect(looksLikeSvg('﻿  \n<?xml version="1.0"?>\n<!-- c -->\n<svg></svg>')).toBe(true);
    expect(looksLikeSvg("<!DOCTYPE svg><svg></svg>")).toBe(true);
  });
  it("rejects html and arbitrary text", () => {
    expect(looksLikeSvg("<html><body>hi</body></html>")).toBe(false);
    expect(looksLikeSvg("<!DOCTYPE html><html></html>")).toBe(false);
    expect(looksLikeSvg("not markup at all")).toBe(false);
    expect(looksLikeSvg("")).toBe(false);
  });
});

describe("sanitizeSvg — accepts benign SVG and returns it byte-for-byte", () => {
  it("passes a benign svg through unchanged", () => {
    const r = sanitizeSvg(BENIGN);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.svg).toBe(BENIGN); // not rewritten — original bytes preserved
  });
  it("allows inline data:image and in-document #fragment refs", () => {
    const ok1 = sanitizeSvg(
      `<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,iVBOR"/></svg>`,
    );
    const ok2 = sanitizeSvg(
      `<svg xmlns="http://www.w3.org/2000/svg"><defs><path id="p" d="M0 0h1v1z"/></defs><use href="#p"/></svg>`,
    );
    expect(ok1.ok).toBe(true);
    expect(ok2.ok).toBe(true);
  });
  it("allows benign <style> without dangerous functions", () => {
    expect(
      sanitizeSvg(
        `<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:#f15a29}</style><rect class="a" width="1" height="1"/></svg>`,
      ).ok,
    ).toBe(true);
  });
});

describe("sanitizeSvg — rejects every active vector", () => {
  const REJECTED: Array<[string, string]> = [
    ["non-svg payload", "<html><script>alert(1)</script></html>"],
    ["<script>", `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`],
    ["onload handler", `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="1" height="1"/></svg>`],
    [
      "onclick handler",
      `<svg xmlns="http://www.w3.org/2000/svg"><rect onclick="alert(1)" width="1" height="1"/></svg>`,
    ],
    [
      "foreignObject with text",
      `<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>x</div></foreignObject></svg>`,
    ],
    [
      "javascript: href",
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><a xlink:href="javascript:alert(1)"><rect width="1" height="1"/></a></svg>`,
    ],
    [
      "entity-encoded javascript: href",
      `<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript&#58;alert(1)"><rect width="1" height="1"/></a></svg>`,
    ],
    [
      "whitespace-obfuscated javascript: href",
      `<svg xmlns="http://www.w3.org/2000/svg"><a href="java\tscript:alert(1)"><rect width="1" height="1"/></a></svg>`,
    ],
    ["external image href", `<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>`],
    ["external use href", `<svg xmlns="http://www.w3.org/2000/svg"><use href="https://evil.example/x.svg#a"/></svg>`],
    [
      "SMIL <set> on an event attr",
      `<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"><set attributeName="onmouseover" to="alert(1)"/></rect></svg>`,
    ],
    [
      "<animate> targeting href",
      `<svg xmlns="http://www.w3.org/2000/svg"><a><animate attributeName="href" to="javascript:alert(1)"/></a></svg>`,
    ],
    [
      "style with url()",
      `<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(https://evil.example/x)" width="1" height="1"/></svg>`,
    ],
    [
      "<style> with @import",
      `<svg xmlns="http://www.w3.org/2000/svg"><style>@import url(https://evil.example/x.css)</style></svg>`,
    ],
  ];
  for (const [name, payload] of REJECTED) {
    it(`rejects ${name}`, () => {
      expect(sanitizeSvg(payload).ok).toBe(false);
    });
  }
  it("rejects oversize input", () => {
    const big = `<svg xmlns="http://www.w3.org/2000/svg">${"<rect/>".repeat(2_000_000)}</svg>`;
    expect(sanitizeSvg(big).ok).toBe(false);
  });
});

const svg = (body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${body}<rect width="1" height="1"/></svg>`;

describe("sanitizeSvg — accepts CSS that design tools export", () => {
  it("accepts an Illustrator <style> that fills with url(#linear-gradient), unchanged", () => {
    const input = svg(
      `<defs><style>.cls-1{fill:url(#linear-gradient);}</style><linearGradient id="linear-gradient"><stop offset="0" stop-color="#fff"/></linearGradient></defs><rect class="cls-1"/>`,
    );
    const r = sanitizeSvg(input);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.svg).toBe(input);
  });

  it('accepts style="fill:url(#a)"', () => {
    expect(sanitizeSvg(svg(`<rect style="fill:url(#a)" width="1" height="1"/>`)).ok).toBe(true);
  });

  it("accepts a CSS child combinator in <style>", () => {
    expect(sanitizeSvg(svg(`<style>g > path{fill:red}</style><g><path d="M0 0"/></g>`)).ok).toBe(true);
  });

  it("accepts quoted and spaced same-document refs", () => {
    expect(sanitizeSvg(svg(`<style>.a{fill:url( '#g' )}.b{clip-path:url("#c-1")}</style>`)).ok).toBe(true);
    expect(sanitizeSvg(svg(`<rect style="mask:URL( #m_2 )"/>`)).ok).toBe(true);
  });

  it("accepts gradient ids in non-Latin scripts", () => {
    expect(sanitizeSvg(svg(`<style>.a{fill:url(#_名称未設定グラデーション_2);}</style>`)).ok).toBe(true);
    expect(sanitizeSvg(svg(`<rect style="fill:url(#Безымянный_градиент_2)"/>`)).ok).toBe(true);
  });

  it("accepts a <style> whose CSS is wrapped in CDATA", () => {
    expect(sanitizeSvg(svg(`<style type="text/css"><![CDATA[\n  .st0{fill:url(#SVGID_1_);}\n]]></style>`)).ok).toBe(
      true,
    );
  });
});

describe("sanitizeSvg — still rejects off-document CSS url() and markup in <style>", () => {
  const OFF_DOCUMENT_URLS = [
    "url(https://evil.example/x.png)",
    "url(//evil.example)",
    "url(data:image/png;base64,iVBOR)",
    'url( "javascript:alert(1)")',
    "url(x.png)",
    "url(#a) , url(https://evil.example/x.png)",
    "url('#a)",
    "url(#a\\29 https://evil.example)",
    "u\\72l(https://evil.example)",
    "url(/**/#a)",
    "url (#a)",
    "&#117;rl(https://evil.example)",
    "url&#40;https://evil.example)",
    "url(&#104;ttps://evil.example)",
    "url(&quot;#a&quot;&#41; url(https://evil.example)",
  ];
  for (const value of OFF_DOCUMENT_URLS) {
    it(`rejects ${value} in <style>`, () => {
      expect(sanitizeSvg(svg(`<style>.a{fill:${value}}</style>`)).ok).toBe(false);
    });
    it(`rejects ${value} in style=`, () => {
      const attr = value.replaceAll('"', "&quot;");
      expect(sanitizeSvg(svg(`<rect style="fill:${attr}"/>`)).ok).toBe(false);
    });
  }

  it("rejects refs that only look like url(#…) after decoding entities twice", () => {
    expect(sanitizeSvg(svg(`<rect style="background:url(&amp;#35;a)"/>`)).ok).toBe(false);
    expect(sanitizeSvg(svg(`<style>.a{background:url(&amp;#35;a)}</style>`)).ok).toBe(false);
    expect(sanitizeSvg(svg(`<style><![CDATA[.a{background:url(&quot;#a&quot;)}]]></style>`)).ok).toBe(false);
    expect(sanitizeSvg(svg(`<style>.a{background:url(&amp;quot;#a&amp;quot;)}</style>`)).ok).toBe(false);
  });

  it("rejects padded or unterminated character references in <style>", () => {
    for (const css of [
      ".a{background:&#0000000117;rl(https://evil.example/x)}",
      ".a{background:&#x0000000075;rl(https://evil.example/x)}",
      ".a{background:url&#00000000040;https://evil.example/x)}",
      ".a{background:&#x000000005c;75rl(https://evil.example/x)}",
      ".a{background:url&#40https://evil.example/x)}",
    ]) {
      expect(sanitizeSvg(svg(`<style>${css}</style>`)).ok).toBe(false);
    }
  });

  it("rejects the other CSS denies even next to a safe url(#…)", () => {
    for (const css of [
      "@import 'x.css';",
      ".a{width:expression(alert(1))}",
      ".a{behavior:url(#a)}",
      ".a{-moz-binding:url(#a)}",
      ".a{background:image-set(url(#a) 1x)}",
      ".a{background:javascript:alert(1)}",
    ]) {
      expect(sanitizeSvg(svg(`<style>.b{fill:url(#g)}${css}</style>`)).ok).toBe(false);
    }
  });

  it("rejects a style element followed by a script", () => {
    expect(sanitizeSvg(svg(`<style></style><script>alert(1)</script>`)).ok).toBe(false);
  });

  it("rejects < inside <style> text, raw or entity-encoded", () => {
    expect(sanitizeSvg(svg(`<style>a{}<b>x</b></style>`)).ok).toBe(false);
    expect(sanitizeSvg(svg(`<style>a{} &lt;/style&gt;</style>`)).ok).toBe(false);
    expect(sanitizeSvg(svg(`<style>a{} &#60;</style>`)).ok).toBe(false);
  });

  it("rejects markup smuggled around or inside a CDATA wrapper", () => {
    expect(sanitizeSvg(svg(`<style><![CDATA[a{}]]><b>x</b></style>`)).ok).toBe(false);
    expect(sanitizeSvg(svg(`<style><![CDATA[a{}<b>x</b>]]></style>`)).ok).toBe(false);
    expect(sanitizeSvg(svg(`<style><![CDATA[a{}]]>]]></style>`)).ok).toBe(false);
  });

  it("keeps > out of the style attribute", () => {
    expect(sanitizeSvg(svg(`<rect style="fill:red>"/>`)).ok).toBe(false);
  });

  it("still rejects an embedded data:image/svg+xml image", () => {
    expect(sanitizeSvg(svg(`<image xlink:href="data:image/svg+xml;base64,PHN2Zy8+"/>`)).ok).toBe(false);
  });
});

const XHTML_DIV = (style: string) => `<div xmlns="http://www.w3.org/1999/xhtml" style="${style}"></div>`;

describe("sanitizeSvg — Figma paint-only <foreignObject>", () => {
  it("accepts an angular gradient export, unchanged", () => {
    const input = svg(
      `<g clip-path="url(#paint0_angular_1_2_clip_path)" data-figma-skip-parse="true"><g transform="matrix(0 0.024 -0.024 0 24 24)"><foreignObject x="-1000" y="-1000" width="2000" height="2000">${XHTML_DIV("background:conic-gradient(from 90deg,rgba(255, 92, 168, 1) 0deg,rgba(140, 82, 255, 1) 360deg);height:100%;width:100%;opacity:1")}</foreignObject></g></g><path d="M4 4L24 44L44 4H4Z" data-figma-gradient-fill="{&#34;type&#34;:&#34;GRADIENT_ANGULAR&#34;}"/><defs><clipPath id="paint0_angular_1_2_clip_path"><path d="M4 4L24 44L44 4H4Z"/></clipPath></defs>`,
    );
    const r = sanitizeSvg(input);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.svg).toBe(input);
  });

  it("accepts a background blur export", () => {
    expect(
      sanitizeSvg(
        svg(
          `<foreignObject x="-4" y="-4" width="56" height="56">${XHTML_DIV("backdrop-filter:blur(2px);clip-path:url(#bgblur_0_1_2_clip_path);height:100%;width:100%")}</foreignObject><g data-figma-bg-blur-radius="4"><rect width="48" height="48" rx="12"/></g><defs><clipPath id="bgblur_0_1_2_clip_path"><rect width="48" height="48"/></clipPath></defs>`,
        ),
      ).ok,
    ).toBe(true);
  });

  const REJECTED: Array<[string, string]> = [
    [
      "a form",
      `<foreignObject><form xmlns="http://www.w3.org/1999/xhtml" action="https://evil.example"></form></foreignObject>`,
    ],
    [
      "an img",
      `<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><img src="data:image/png;base64,iVBOR"/></div></foreignObject>`,
    ],
    [
      "an extra div attribute",
      `<foreignObject><div xmlns="http://www.w3.org/1999/xhtml" class="a"></div></foreignObject>`,
    ],
    [
      "an off-document url() in the div style",
      `<foreignObject>${XHTML_DIV("background:url(https://evil.example/x.png)")}</foreignObject>`,
    ],
    [
      "a <foreignObject> linkedom reads as <title> text",
      `<title><foreignObject><form action="https://evil.example"/></foreignObject></title>`,
    ],
    [
      "a <foreignObject> linkedom reads as <textarea> text",
      `<textarea><foreignObject><form action="https://evil.example"/></foreignObject></textarea>`,
    ],
    ["a <foreignObject> mentioned in a comment", `<!-- <foreignObject> -->`],
  ];
  for (const [name, body] of REJECTED) {
    it(`rejects ${name}`, () => {
      expect(sanitizeSvg(svg(body)).ok).toBe(false);
    });
  }

  it("rejects CDATA or a comment inside the admitted div", () => {
    for (const inner of ["<![CDATA[Your session expired]]>", "<!-- c -->"]) {
      const div = XHTML_DIV("height:100%").replace("></div>", `>${inner}</div>`);
      expect(sanitizeSvg(svg(`<foreignObject>${div}</foreignObject>`)).ok).toBe(false);
    }
  });

  it("rejects a <foreignObject> carried by a declared entity", () => {
    const form = `&#60;foreignObject&#62;&#60;form xmlns='http://www.w3.org/1999/xhtml' action='https://evil.example'/&#62;&#60;/foreignObject&#62;`;
    const general = `<!DOCTYPE svg [<!ENTITY x "><!--"><!ENTITY fo "${form}">]><!--c-->${svg("&fo;")}`;
    const parameter = `<!DOCTYPE svg [<!ENTITY x "><!--"><!ENTITY % p "&#60;!ENTITY fo '${form.replaceAll("&#", "&#38;#")}'&#62;">%p;]><!--c-->${svg("&fo;")}`;
    expect(sanitizeSvg(general).ok).toBe(false);
    expect(sanitizeSvg(parameter).ok).toBe(false);
  });

  it("rejects a processing instruction that hides markup from our parser", () => {
    const form = `<form xmlns="http://www.w3.org/1999/xhtml" action="https://evil.example"><input name="pw"/></form>`;
    for (const end of [">", "&#63;>", "&#x3f;>"]) {
      expect(sanitizeSvg(svg(`<foreignObject><?x ${end} </foreignObject></svg> ?>${form}</foreignObject>`)).ok).toBe(
        false,
      );
    }
    expect(
      sanitizeSvg(
        svg(`<image href="#"><?x > </image></svg> ?><set attributeName="href" to="https://evil.example"/></image>`),
      ).ok,
    ).toBe(false);
  });

  it("keeps the processing instructions design tools write", () => {
    const xmp = `<metadata><?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x/><?xpacket end="w"?></metadata>`;
    expect(sanitizeSvg(`<?xml version="1.0" encoding="UTF-8"?>${svg(xmp)}`).ok).toBe(true);
  });

  it("rejects attribute defaults declared in a DTD", () => {
    const dtd = (decl: string) => `<!DOCTYPE svg [<!ATTLIST x y CDATA "><!--">${decl}]><!--c-->`;
    expect(sanitizeSvg(`${dtd(`<!ATTLIST svg onload CDATA "alert(1)">`)}${svg("")}`).ok).toBe(false);
    const div = `<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"></div></foreignObject>`;
    const style = `<!ATTLIST div style CDATA "background:url(https://evil.example/x.png)">`;
    expect(sanitizeSvg(`${dtd(style)}${svg(div)}`).ok).toBe(false);
  });

  it("rejects an encoding that reads ASCII bytes differently", () => {
    const script = "<scr\x1b(Bipt>alert(1)</scr\x1b(Bipt>";
    expect(sanitizeSvg(`<?xml version="1.0" encoding="ISO-2022-JP"?>${svg(script)}`).ok).toBe(false);
    expect(sanitizeSvg(`<?xml version="1.0" encoding="iso-8859-1"?>${svg("")}`).ok).toBe(true);
  });

  it("rejects an external stylesheet processing instruction", () => {
    expect(sanitizeSvg(`<?xml-stylesheet href="https://evil.example/x.css"?>${svg("")}`).ok).toBe(false);
  });

  it("rejects a <foreignObject> after the closing </svg>", () => {
    expect(sanitizeSvg(`${svg("")}<foreignObject>${XHTML_DIV("height:100%")}</foreignObject>`).ok).toBe(false);
  });
});

describe("sanitizeSvg — XML prefixes name the same elements and attributes", () => {
  const prefixed = (body: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:s="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink">${body}</svg>`;
  const REJECTED: Array<[string, string]> = [
    ["<h:script>", "<h:script>alert(document.domain)</h:script>"],
    ["<h:iframe>", `<h:iframe src="#a"></h:iframe>`],
    [
      "<s:foreignObject> holding a form",
      `<s:foreignObject><h:form action="https://evil.example"></h:form></s:foreignObject>`,
    ],
    ["<s:set>", `<rect><s:set attributeName="fill" to="red"/></rect>`],
    ["an external x:href", `<use x:href="https://evil.example/x.svg#a"/>`],
    ["an h:onclick handler", `<rect h:onclick="alert(1)"/>`],
    ["off-document CSS in <h:style>", "<h:style>@import url(https://evil.example/x.css)</h:style>"],
  ];
  for (const [name, body] of REJECTED) {
    it(`rejects ${name}`, () => {
      expect(sanitizeSvg(prefixed(body)).ok).toBe(false);
    });
  }
});

describe("constants", () => {
  it("exports the canonical svg mime", () => {
    expect(SVG_MIME).toBe("image/svg+xml");
  });
});
